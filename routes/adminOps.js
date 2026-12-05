// ---------------------------------------------------------------------------
// Admin routes the admin panel calls that did not exist yet (all were 404):
//   GET    /api/admin/subscriptions        GET  /api/admin/notifications
//   POST   /api/admin/notifications        GET  /api/admin/videos
//   POST   /api/admin/videos/:id/retry     GET  /api/admin/quota
//   GET    /api/admin/live                 GET  /api/admin/error-logs
//   DELETE /api/admin/error-logs           GET  /api/admin/ai-usage
//   GET    /api/admin/users/:id/profile
//   POST   /api/admin/users/:id/diamonds   POST /api/admin/users/:id/free-uploads
// Mounted from routes/admin.js (so protect + adminOnly already apply).
// ---------------------------------------------------------------------------
const express = require('express');
const mongoose = require('mongoose');
const User = require('../models/User');
const Video = require('../models/Video');
const Transaction = require('../models/Transaction');
const Notification = require('../models/Notification');
const ErrorLog = require('../models/ErrorLog');
const AiUsageLog = require('../models/AiUsageLog');
const AdminBroadcast = require('../models/AdminBroadcast');
const AdminAction = require('../models/AdminAction');
const { sendPushToUser } = require('../utils/push');

const router = express.Router();

const DAY_MS = 24 * 3600 * 1000;
const IST_MS = 5.5 * 3600 * 1000;
const PLAN_VALID_MS = Number(process.env.PLAN_VALID_DAYS || 30) * DAY_MS;
const PAGE_SIZE = 20;

const isId = (id) => mongoose.Types.ObjectId.isValid(id);
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pageOf = (req) => Math.max(1, parseInt(req.query.page, 10) || 1);
const fail = (res, err, code = 500) => res.status(code).json({ success: false, message: err.message || String(err) });

// What the admin UI needs to draw a user (channel logo, name, email ...). Never tokens/passwords.
const USER_CARD = 'userId name username email mobile avatar isActive youtubeChannel.channelId youtubeChannel.channelTitle youtubeChannel.thumbnail youtubeChannel.customUrl';

// IST calendar day helpers (day changes at 12:00 AM IST)
const istDateStr = (d) => new Date(new Date(d).getTime() + IST_MS).toISOString().slice(0, 10);
const istDayStart = (daysBack = 0) => {
  const startIst = Math.floor((Date.now() + IST_MS) / DAY_MS) * DAY_MS;
  return new Date(startIst - IST_MS - daysBack * DAY_MS);
};

// ---------------------------------------------------------------------------
// USER PROFILE + DIAMONDS / FREE UPLOADS
// ---------------------------------------------------------------------------

// Admin-UI video status from the DB status + platform targets.
const uiVideoStatus = (v, now = new Date()) => {
  if (v.status === 'uploaded' || v.status === 'partially_uploaded') return 'published';
  if (v.status === 'failed') return 'failed';
  if (v.status === 'processing') return 'processing';
  const scheduled = (v.platforms || []).some((p) => p.scheduledAt && new Date(p.scheduledAt) > now && ['pending', 'queued'].includes(p.status));
  return scheduled ? 'scheduled' : 'queued';
};

const shapeVideo = (v) => {
  const targets = v.platforms || [];
  const yt = targets.find((p) => p.platform === 'youtube');
  const failed = targets.find((p) => p.status === 'failed' && p.failReason);
  const times = targets.map((p) => p.scheduledAt).filter(Boolean).map((d) => new Date(d).getTime());
  return {
    _id: v._id,
    title: (targets.find((p) => p.title) || {}).title || (targets.find((p) => p.caption) || {}).caption || 'Untitled',
    status: uiVideoStatus(v),
    user: v.user,
    youtubeVideoId: (yt && yt.platformPostId) || v.platformPostId || '',
    scheduledAt: times.length ? new Date(Math.min(...times)) : null,
    createdAt: v.createdAt,
    retryCount: targets.reduce((m, p) => Math.max(m, p.retryCount || 0), 0),
    error: failed ? failed.failReason : ''
  };
};

// Mongo filters per UI status (kept in one place; used by list, counts and profile).
const videoFilter = (status, now = new Date()) => {
  const notDraft = { status: { $ne: 'draft' } };
  const scheduledElem = { platforms: { $elemMatch: { scheduledAt: { $gt: now }, status: { $in: ['pending', 'queued'] } } } };
  switch (status) {
    case 'published': return { status: { $in: ['uploaded', 'partially_uploaded'] } };
    case 'failed': return { status: 'failed' };
    case 'processing': return { status: 'processing' };
    case 'scheduled': return { status: 'queued', ...scheduledElem };
    case 'queued': return { status: 'queued', $nor: [scheduledElem] };
    default: return notDraft;
  }
};

router.get('/users/:id/profile', async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid user id' });
    const user = await User.findById(req.params.id)
      .select('-password -refreshTokens -fcmTokens -oneSignalPlayerIds -metaPendingPages -youtubeChannel.accessToken -youtubeChannel.refreshToken -connectedDrive -connectedFacebook')
      .lean();
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    const uid = user._id;
    const now = new Date();
    const statuses = ['queued', 'processing', 'scheduled', 'published', 'failed'];

    const [payments, lastMonth, total, recentRaw, notifications, ...statusCounts] = await Promise.all([
      Transaction.find({ user: uid, type: { $in: ['diamond_purchase', 'subscription_charge', 'live_plan_purchase'] } })
        .sort({ createdAt: -1 }).limit(50).lean(),
      Transaction.findOne({ user: uid, type: 'subscription_charge', status: 'approved', cashfreeOrderId: /^TM/ }).sort({ reviewedAt: -1 }).lean(),
      Video.countDocuments({ user: uid, status: { $ne: 'draft' } }),
      Video.find({ user: uid, status: { $ne: 'draft' } }).sort({ createdAt: -1 }).limit(10).lean(),
      Notification.countDocuments({ user: uid }),
      ...statuses.map((s) => Video.countDocuments({ user: uid, ...videoFilter(s, now) }))
    ]);

    const byStatus = {};
    statuses.forEach((s, i) => { byStatus[s] = statusCounts[i]; });

    let subscription = { status: 'none' };
    if (lastMonth && lastMonth.reviewedAt) {
      const expiresAt = new Date(new Date(lastMonth.reviewedAt).getTime() + PLAN_VALID_MS);
      const active = expiresAt > now && lastMonth.utrNumber !== 'EXPIRED';
      subscription = { status: active ? 'active' : 'expired', paidAt: lastMonth.reviewedAt, expiresAt, amountINR: lastMonth.amountINR };
    }

    res.json({
      success: true,
      user,
      wallet: { diamondBalance: user.diamondBalance || 0, freeUploadsRemaining: user.freeUploadsRemaining || 0 },
      subscription,
      payments: payments.map((p) => ({
        _id: p._id,
        amountINR: p.amountINR,
        status: p.status,
        createdAt: p.createdAt,
        orderId: p.cashfreeOrderId || '',
        diamondPackage: p.type === 'diamond_purchase' ? { diamonds: p.diamondPackage, label: `${p.diamondPackage} diamonds` } : null
      })),
      videos: {
        total,
        byStatus,
        recent: recentRaw.map((v) => { const s = shapeVideo(v); delete s.user; return s; })
      },
      notifications
    });
  } catch (err) {
    fail(res, err);
  }
});

// Shared by diamonds + free-uploads: signed integer amount, reason >= 3 chars, never goes below 0.
const adjustField = (field, action, label) => async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid user id' });
    const amount = Number(req.body.amount);
    const reason = String(req.body.reason || '').trim();
    if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 100000) {
      return res.status(400).json({ success: false, message: 'Amount must be a non-zero whole number (max 100000)' });
    }
    if (reason.length < 3) return res.status(400).json({ success: false, message: 'Reason is required (min 3 characters)' });

    // Atomic: a removal only applies if the user still has enough, so the balance can never go negative.
    const cond = { _id: req.params.id };
    if (amount < 0) cond[field] = { $gte: -amount };
    const after = await User.findOneAndUpdate(cond, { $inc: { [field]: amount } }, { new: true }).select(`${field}`);
    if (!after) {
      const exists = await User.exists({ _id: req.params.id });
      if (!exists) return res.status(404).json({ success: false, message: 'User not found' });
      return res.status(400).json({ success: false, message: `User does not have enough ${label} to remove` });
    }

    await AdminAction.create({
      admin: req.user._id, user: req.params.id, action, amount,
      before: after[field] - amount, after: after[field], reason: reason.slice(0, 300)
    });
    Notification.create({
      user: req.params.id, type: 'admin_message',
      title: amount > 0 ? `${amount} ${label} added 🎁` : `${-amount} ${label} removed`,
      message: amount > 0 ? `TubePilot added ${amount} ${label} to your account.` : `${-amount} ${label} were removed from your account by TubePilot support.`
    }).catch(() => {});

    res.json({
      success: true,
      message: `${amount > 0 ? 'Added' : 'Removed'} ${Math.abs(amount)} ${label}`,
      user: { _id: after._id, [field]: after[field] }
    });
  } catch (err) {
    fail(res, err);
  }
};

router.post('/users/:id/diamonds', adjustField('diamondBalance', 'diamonds', 'diamonds'));
router.post('/users/:id/free-uploads', adjustField('freeUploadsRemaining', 'free_uploads', 'uploads'));

// ---------------------------------------------------------------------------
// SUBSCRIPTIONS (Rs10 month = approved subscription_charge, order id "TM...")
// ---------------------------------------------------------------------------
router.get('/subscriptions', async (req, res) => {
  try {
    const status = ['active', 'expired', 'all'].includes(req.query.status) ? req.query.status : 'all';
    const page = pageOf(req);
    const search = String(req.query.search || '').trim().slice(0, 100);
    const now = Date.now();

    // newest paid month per user
    const latest = await Transaction.aggregate([
      { $match: { type: 'subscription_charge', status: 'approved', cashfreeOrderId: /^TM/, reviewedAt: { $ne: null } } },
      { $sort: { reviewedAt: -1 } },
      { $group: { _id: '$user', txn: { $first: '$$ROOT' } } },
      { $limit: 10000 }
    ]);

    const users = await User.find({ _id: { $in: latest.map((l) => l._id) } }).select(`${USER_CARD} diamondBalance freeUploadsRemaining`).lean();
    const byId = new Map(users.map((u) => [String(u._id), u]));

    let rows = latest
      .map(({ _id, txn }) => {
        const user = byId.get(String(_id));
        if (!user) return null;
        const expiresAt = new Date(new Date(txn.reviewedAt).getTime() + PLAN_VALID_MS);
        const active = expiresAt.getTime() > now && txn.utrNumber !== 'EXPIRED';
        return {
          _id: txn._id,
          user,
          amountINR: txn.amountINR,
          status: active ? 'active' : 'expired',
          paidAt: txn.reviewedAt,
          expiresAt,
          daysLeft: active ? Math.max(0, Math.ceil((expiresAt.getTime() - now) / DAY_MS)) : 0,
          uploadsLeft: user.freeUploadsRemaining || 0,
          diamondBalance: user.diamondBalance || 0,
          orderId: txn.cashfreeOrderId || ''
        };
      })
      .filter(Boolean);

    if (search) {
      const rx = new RegExp(escapeRegex(search), 'i');
      rows = rows.filter((r) => [r.user.username, r.user.email, r.user.name, r.user.userId, r.user.mobile, r.orderId].some((f) => f && rx.test(String(f))));
    }

    const counts = {
      active: rows.filter((r) => r.status === 'active').length,
      expired: rows.filter((r) => r.status === 'expired').length,
      total: rows.length
    };
    if (status !== 'all') rows = rows.filter((r) => r.status === status);
    rows.sort((a, b) => (status === 'expired' ? b.expiresAt - a.expiresAt : a.status === b.status ? a.expiresAt - b.expiresAt : a.status === 'active' ? -1 : 1));

    const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    res.json({ success: true, items: rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), counts, page, pages });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// NOTIFICATIONS (send + history)
// ---------------------------------------------------------------------------
router.post('/notifications', async (req, res) => {
  try {
    const target = req.body.target === 'user' ? 'user' : req.body.target === 'all' ? 'all' : null;
    const title = String(req.body.title || '').trim().slice(0, 100);
    const message = String(req.body.message || '').trim().slice(0, 500);
    if (!target) return res.status(400).json({ success: false, message: 'target must be "all" or "user"' });
    if (!title || !message) return res.status(400).json({ success: false, message: 'Title and message are required' });

    let recipients;
    let singleUser = null;
    if (target === 'user') {
      const uid = String(req.body.userId || '').trim();
      if (!isId(uid)) return res.status(400).json({ success: false, message: 'A valid userId is required' });
      singleUser = await User.findOne({ _id: uid, role: 'user' }).select('_id fcmTokens');
      if (!singleUser) return res.status(404).json({ success: false, message: 'User not found' });
      recipients = [singleUser];
    } else {
      recipients = await User.find({ role: 'user', isActive: true }).select('_id fcmTokens').lean();
    }

    // in-app notifications (bell list), in chunks
    for (let i = 0; i < recipients.length; i += 1000) {
      await Notification.insertMany(
        recipients.slice(i, i + 1000).map((u) => ({ user: u._id, type: 'admin_message', title, message })),
        { ordered: false }
      );
    }

    await AdminBroadcast.create({ admin: req.user._id, target, user: singleUser ? singleUser._id : null, title, message, sentCount: recipients.length });

    // phone push in the background so the admin does not wait for thousands of sends
    setImmediate(async () => {
      for (let i = 0; i < recipients.length; i += 20) {
        await Promise.all(
          recipients.slice(i, i + 20).map((u) => sendPushToUser(u, { title, body: message, data: { type: 'admin_message' } }).catch(() => {}))
        );
      }
    });

    res.json({ success: true, sentCount: recipients.length, message: `Sent to ${recipients.length} user${recipients.length === 1 ? '' : 's'}` });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/notifications', async (req, res) => {
  try {
    const page = pageOf(req);
    const [items, total] = await Promise.all([
      AdminBroadcast.find().sort({ createdAt: -1 }).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).populate('user', 'username email name').lean(),
      AdminBroadcast.countDocuments()
    ]);
    res.json({ success: true, items, page, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)), total });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// VIDEOS & QUEUE (+ retry)
// ---------------------------------------------------------------------------
router.get('/videos', async (req, res) => {
  try {
    const tabs = ['all', 'queued', 'processing', 'scheduled', 'published', 'failed'];
    const status = tabs.includes(req.query.status) ? req.query.status : 'all';
    const page = pageOf(req);
    const search = String(req.query.search || '').trim().slice(0, 100);
    const now = new Date();

    const filter = videoFilter(status, now);
    if (search) {
      const rx = new RegExp(escapeRegex(search), 'i');
      filter.$and = [...(filter.$and || []), { $or: [{ 'platforms.title': rx }, { 'platforms.caption': rx }, { platformPostId: rx }, { 'platforms.platformPostId': rx }] }];
    }

    const [items, matched, ...c] = await Promise.all([
      Video.find(filter).sort({ createdAt: -1 }).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).populate('user', USER_CARD).lean(),
      Video.countDocuments(filter),
      ...['queued', 'processing', 'scheduled', 'published', 'failed'].map((s) => Video.countDocuments(videoFilter(s, now))),
      Video.countDocuments(videoFilter('all', now))
    ]);

    res.json({
      success: true,
      items: items.map(shapeVideo),
      counts: { queued: c[0], processing: c[1], scheduled: c[2], published: c[3], failed: c[4], total: c[5] },
      page,
      pages: Math.max(1, Math.ceil(matched / PAGE_SIZE))
    });
  } catch (err) {
    fail(res, err);
  }
});

// Re-queues every failed target of a video. retryCount is reset so the scheduler (max 3 tries) picks it up again.
router.post('/videos/:id/retry', async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid video id' });
    const video = await Video.findById(req.params.id);
    if (!video) return res.status(404).json({ success: false, message: 'Video not found' });

    const failed = video.platforms.filter((p) => p.status === 'failed');
    if (!failed.length) return res.status(400).json({ success: false, message: 'This video has no failed uploads to retry' });
    if (video.refundIssued) {
      return res.status(400).json({ success: false, message: 'This upload was already refunded to the user, so it cannot be retried. Ask the user to upload again.' });
    }

    failed.forEach((p) => { p.status = 'queued'; p.retryCount = 0; p.failReason = ''; });
    video.recomputeStatus();
    await video.save();
    res.json({ success: true, message: `Re-queued ${failed.length} failed upload${failed.length === 1 ? '' : 's'}` });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// YOUTUBE QUOTA (estimate: 1 upload = 1600 units, privacy promote = 50 units)
// YouTube's daily quota resets at midnight Pacific time.
// ---------------------------------------------------------------------------
const QUOTA_LIMIT = Number(process.env.YOUTUBE_DAILY_QUOTA || 10000);
const UNITS_UPLOAD = 1600;
const UNITS_UPDATE = 50;

const pacificDate = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const msUntilPacificMidnight = () => {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date());
  const g = (t) => Number(p.find((x) => x.type === t).value);
  return Math.max((86400 - (g('hour') * 3600 + g('minute') * 60 + g('second'))) * 1000, 1000);
};

router.get('/quota', async (req, res) => {
  try {
    const resetsAt = new Date(Date.now() + msUntilPacificMidnight());
    const since = new Date(resetsAt.getTime() - 8 * DAY_MS);

    const videos = await Video.find({ 'platforms.platform': 'youtube', updatedAt: { $gte: since } }).select('updatedAt platforms.platform platforms.status platforms.youtubePrivacyPromoted').lean();

    const days = {}; // 'YYYY-MM-DD' (Pacific) -> { uploads, updates }
    for (const v of videos) {
      const key = pacificDate(new Date(v.updatedAt));
      const d = days[key] || (days[key] = { uploads: 0, updates: 0 });
      for (const p of v.platforms || []) {
        if (p.platform !== 'youtube' || p.status !== 'uploaded') continue;
        d.uploads += 1;
        if (p.youtubePrivacyPromoted) d.updates += 1;
      }
    }

    const todayKey = pacificDate(new Date());
    const today = days[todayKey] || { uploads: 0, updates: 0 };
    const uploadUnits = today.uploads * UNITS_UPLOAD;
    const updateUnits = today.updates * UNITS_UPDATE;

    let breakerUntil = null;
    try { breakerUntil = require('../utils/youtubePublic').getQuotaBlockedUntil(); } catch (_) { /* helper missing -> no breaker info */ }
    const breakerActive = !!breakerUntil && breakerUntil > Date.now();

    let used = uploadUnits + updateUnits;
    if (breakerActive) used = Math.max(used, QUOTA_LIMIT); // Google itself said the quota is gone
    const remaining = Math.max(0, QUOTA_LIMIT - used);

    const last7Days = [];
    for (let i = 6; i >= 0; i--) {
      const key = pacificDate(new Date(Date.now() - i * DAY_MS));
      const d = days[key] || { uploads: 0, updates: 0 };
      last7Days.push({ date: key, used: d.uploads * UNITS_UPLOAD + d.updates * UNITS_UPDATE });
    }

    res.json({
      success: true,
      limit: QUOTA_LIMIT,
      used,
      remaining,
      percent: Math.min(100, Math.round((used / QUOTA_LIMIT) * 100)),
      breakerActive,
      breakerUntil: breakerActive ? new Date(breakerUntil) : null,
      resetsAt,
      breakdown: {
        uploads: { count: today.uploads, units: uploadUnits },
        updates: { count: today.updates, units: updateUnits },
        searches: { count: 0, units: 0 },
        other: { count: 0, units: 0 }
      },
      last7Days,
      note: 'Estimated from uploads saved in the database (1,600 units each). Searches and other API calls are not counted, so real usage can be higher.'
    });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// LIVE MONITOR (reads the LiveStreamLog collection that routes/liveStream.js writes)
// ---------------------------------------------------------------------------
router.get('/live', async (req, res) => {
  try {
    const LiveStreamLog = mongoose.models.LiveStreamLog;
    if (!LiveStreamLog) return res.json({ success: true, live: [], recent: [], counts: { live: 0, today: 0 } });

    const now = new Date();
    const [liveRaw, recentRaw, today] = await Promise.all([
      LiveStreamLog.find({ status: 'live', expiresAt: { $gt: now } }).sort({ startedAt: -1 }).populate('userId', USER_CARD).lean(),
      LiveStreamLog.find({ $or: [{ status: 'ended' }, { expiresAt: { $lte: now } }] }).sort({ startedAt: -1 }).limit(50).populate('userId', USER_CARD).lean(),
      LiveStreamLog.countDocuments({ startedAt: { $gte: istDayStart(0) } })
    ]);

    const shape = (s) => {
      const end = s.endedAt || (s.expiresAt && s.expiresAt < now ? s.expiresAt : null);
      return {
        _id: s._id,
        user: s.userId,
        title: s.title || '',
        source: s.source,
        watchUrl: s.watchUrl || null,
        isFreeTrial: !!s.isFreeTrial,
        startedAt: s.startedAt,
        endedAt: s.endedAt || null,
        durationSec: end ? Math.max(0, Math.round((new Date(end) - new Date(s.startedAt)) / 1000)) : null
      };
    };

    res.json({ success: true, live: liveRaw.map(shape), recent: recentRaw.map(shape), counts: { live: liveRaw.length, today } });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// ERROR LOGS
// ---------------------------------------------------------------------------
router.get('/error-logs', async (req, res) => {
  try {
    const types = ['ai', 'upload', 'quota', 'payment', 'server'];
    const type = types.includes(req.query.type) ? req.query.type : 'all';
    const page = pageOf(req);
    const filter = type === 'all' ? {} : { type };

    const [items, matched, grouped] = await Promise.all([
      ErrorLog.find(filter).sort({ createdAt: -1 }).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).populate('user', USER_CARD).lean(),
      ErrorLog.countDocuments(filter),
      ErrorLog.aggregate([{ $group: { _id: '$type', n: { $sum: 1 } } }])
    ]);

    const counts = { ai: 0, upload: 0, quota: 0, payment: 0, server: 0, total: 0 };
    grouped.forEach((g) => { if (g._id in counts) counts[g._id] = g.n; counts.total += g.n; });

    res.json({ success: true, items, counts, page, pages: Math.max(1, Math.ceil(matched / PAGE_SIZE)) });
  } catch (err) {
    fail(res, err);
  }
});

router.delete('/error-logs', async (req, res) => {
  try {
    const r = await ErrorLog.deleteMany({});
    res.json({ success: true, message: `Cleared ${r.deletedCount} log${r.deletedCount === 1 ? '' : 's'}` });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// AI USAGE (counts only)
// ---------------------------------------------------------------------------
router.get('/ai-usage', async (req, res) => {
  try {
    const todayStart = istDayStart(0);
    const weekStart = istDayStart(6);

    const [messages, uniqueUsers, today, todayUsers, intentRows, dayRows, topRows] = await Promise.all([
      AiUsageLog.countDocuments(),
      AiUsageLog.distinct('user').then((a) => a.length),
      AiUsageLog.countDocuments({ createdAt: { $gte: todayStart } }),
      AiUsageLog.distinct('user', { createdAt: { $gte: todayStart } }).then((a) => a.length),
      AiUsageLog.aggregate([{ $group: { _id: '$intent', n: { $sum: 1 } } }]),
      AiUsageLog.aggregate([
        { $match: { createdAt: { $gte: weekStart } } },
        { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Kolkata' } }, n: { $sum: 1 } } }
      ]),
      AiUsageLog.aggregate([{ $group: { _id: '$user', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 10 }])
    ]);

    const byIntent = {};
    intentRows.forEach((r) => { byIntent[r._id || 'chat'] = r.n; });

    const dayMap = new Map(dayRows.map((r) => [r._id, r.n]));
    const last7Days = [];
    for (let i = 6; i >= 0; i--) {
      const key = istDateStr(Date.now() - i * DAY_MS);
      last7Days.push({ date: key, messages: dayMap.get(key) || 0 });
    }

    const topUserDocs = await User.find({ _id: { $in: topRows.map((t) => t._id) } }).select(USER_CARD).lean();
    const uMap = new Map(topUserDocs.map((u) => [String(u._id), u]));
    const topUsers = topRows.filter((t) => uMap.has(String(t._id))).map((t) => ({ user: uMap.get(String(t._id)), messages: t.n }));

    res.json({ success: true, totals: { messages, uniqueUsers, today, todayUniqueUsers: todayUsers }, last7Days, byIntent, topUsers });
  } catch (err) {
    fail(res, err);
  }
});

module.exports = router;

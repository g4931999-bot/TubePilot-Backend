const express = require('express');
const mongoose = require('mongoose');
const { protect, adminOnly } = require('../middleware/auth');
const upload = require('../middleware/upload');
const User = require('../models/User');
const Video = require('../models/Video');
const Transaction = require('../models/Transaction');

const PAY_TYPES = ['diamond_purchase', 'subscription_charge'];
const PaymentSettings = require('../models/PaymentSettings');
const Notification = require('../models/Notification');
const GiftCode = require('../models/GiftCode');
const { sendPushToUser } = require('../utils/push');
const { uploadBufferToCloudinary, account1 } = require('../utils/cloudinary');
const { deleteUserAccountCascade } = require('../utils/user');
const { channelCondition, enrichUsers, LITE_SELECT } = require('../utils/userLite');

const router = express.Router();
router.use(protect, adminOnly);

// @route GET /api/admin/dashboard
router.get('/dashboard', async (req, res) => {
  try {
    const [totalUsers, activeUsers, connectedChannels, pendingPayments, approvedPayments, rejectedPayments, uploadQueue] =
      await Promise.all([
        User.countDocuments({ role: 'user' }),
        User.countDocuments({ role: 'user', isActive: true }),
        User.countDocuments({ role: 'user', youtubeChannel: { $ne: null } }),
        Transaction.countDocuments({ type: { $in: PAY_TYPES }, status: 'pending' }),
        Transaction.countDocuments({ type: { $in: PAY_TYPES }, status: 'approved' }),
        Transaction.countDocuments({ type: { $in: PAY_TYPES }, status: 'rejected' }),
        Video.countDocuments({ status: { $in: ['queued', 'processing'] } })
      ]);

    const revenueAgg = await Transaction.aggregate([
      { $match: { type: { $in: PAY_TYPES }, status: 'approved' } },
      { $group: { _id: null, total: { $sum: '$amountINR' } } }
    ]);

    res.json({
      success: true,
      stats: {
        totalUsers,
        activeUsers,
        connectedChannels,
        pendingPayments,
        approvedPayments,
        rejectedPayments,
        revenue: revenueAgg[0]?.total || 0,
        uploadQueue
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// @route GET /api/admin/payments?status=pending
router.get('/payments', async (req, res) => {
  const filter = { type: { $in: PAY_TYPES } };
  if (req.query.status) filter.status = req.query.status;
  // lean() => real saved fields (gmail, username, mobile, channel handle + logo) come through as-is.
  // Only safe fields are selected - tokens are never sent.
  const transactions = await Transaction.find(filter)
    .populate('user', 'userId name username email mobile mobileIsWhatsapp avatar youtubeChannel.channelId youtubeChannel.channelTitle youtubeChannel.thumbnail youtubeChannel.customUrl')
    .sort({ createdAt: -1 })
    .limit(300)
    .lean();
  res.json({ success: true, transactions });
});

// @route PATCH /api/admin/payments/:id/approve
router.patch('/payments/:id/approve', async (req, res) => {
  try {
    const transaction = await Transaction.findById(req.params.id);
    if (!transaction) return res.status(404).json({ success: false, message: 'Transaction not found' });
    if (transaction.status !== 'pending') {
      return res.status(400).json({ success: false, message: `Transaction already ${transaction.status}` });
    }

    const claimed = await Transaction.findOneAndUpdate(
      { _id: transaction._id, status: 'pending' },
      {
        $set: {
          status: 'approved',
          reviewedBy: req.user._id,
          reviewedAt: new Date(),
          adminNote: req.body.note || ''
        }
      },
      { new: true }
    );
    if (!claimed) {
      return res.status(400).json({ success: false, message: 'Transaction was already processed by another request' });
    }

    const user = await User.findByIdAndUpdate(
      claimed.user,
      { $inc: { diamondBalance: claimed.diamondPackage } },
      { new: true }
    );

    await Notification.create({
      user: user._id,
      type: 'payment_approved',
      title: 'Payment Approved 🎉',
      message: `Your payment of ₹${claimed.amountINR} was approved. ${claimed.diamondPackage} diamonds added to your wallet.`
    });
    await sendPushToUser(user, {
      title: 'Payment approved 💎',
      body: `${claimed.diamondPackage} diamonds added to your wallet.`,
      data: { type: 'payment_approved' }
    });

    res.json({ success: true, message: 'Payment approved and diamonds credited', transaction: claimed });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// @route PATCH /api/admin/payments/:id/reject
router.patch('/payments/:id/reject', async (req, res) => {
  try {
    const transaction = await Transaction.findById(req.params.id);
    if (!transaction) return res.status(404).json({ success: false, message: 'Transaction not found' });
    if (transaction.status !== 'pending') {
      return res.status(400).json({ success: false, message: `Transaction already ${transaction.status}` });
    }

    transaction.status = 'rejected';
    transaction.reviewedBy = req.user._id;
    transaction.reviewedAt = new Date();
    transaction.adminNote = req.body.note || 'Payment could not be verified';
    await transaction.save();

    await Notification.create({
      user: transaction.user,
      type: 'payment_rejected',
      title: 'Payment Rejected',
      message: `Your payment request of ₹${transaction.amountINR} was rejected. Reason: ${transaction.adminNote}`
    });
    const rejectedUser = await User.findById(transaction.user);
    if (rejectedUser) {
      await sendPushToUser(rejectedUser, {
        title: 'Payment rejected',
        body: transaction.adminNote,
        data: { type: 'payment_rejected' }
      });
    }

    res.json({ success: true, message: 'Payment rejected', transaction });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// @route GET /api/admin/payment-settings
router.get('/payment-settings', async (req, res) => {
  const settings = (await PaymentSettings.findOne()) || {};
  res.json({ success: true, settings });
});

// @route PUT /api/admin/payment-settings
router.put('/payment-settings', upload.single('qrImage'), async (req, res) => {
  try {
    let settings = await PaymentSettings.findOne();
    if (!settings) settings = new PaymentSettings();

    if (req.body.upiId) settings.upiId = req.body.upiId;
    if (req.body.accountName) settings.accountName = req.body.accountName;
    if (req.body.merchantName) settings.merchantName = req.body.merchantName;

    if (req.file) {
      const result = await uploadBufferToCloudinary(account1, req.file.buffer, {
        resource_type: 'image',
        folder: 'tubepilot/qr_codes',
        public_id: `qr_${Date.now()}`
      });
      settings.qrImageUrl = result.secure_url;
    }

    settings.updatedBy = req.user._id;
    await settings.save();

    res.json({ success: true, settings });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// @route GET /api/admin/users?search=text&channel=connected|not_connected|handle_missing&limit=
// Returns UserLite items + counts.channelConnected / channelNotConnected / handleMissing.
router.get('/users', async (req, res) => {
  try {
    const and = [{ role: 'user' }];
    const search = (req.query.search || '').trim().slice(0, 100);
    if (search) {
      const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      and.push({ $or: [{ username: regex }, { email: regex }, { name: regex }, { userId: regex }, { mobile: regex }] });
    }
    const cc = channelCondition(String(req.query.channel || ''));
    if (cc) and.push(cc);
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 100));
    const query = { $and: and };
    const base = { role: 'user' };

    const [rows, total, cConnected, cNot, cMissing] = await Promise.all([
      User.find(query).select(LITE_SELECT).sort({ createdAt: -1 }).limit(limit).lean(),
      User.countDocuments(query),
      User.countDocuments({ ...base, ...channelCondition('connected') }),
      User.countDocuments({ ...base, ...channelCondition('not_connected') }),
      User.countDocuments({ ...base, ...channelCondition('handle_missing') })
    ]);

    res.json({
      success: true,
      users: await enrichUsers(rows),
      total,
      counts: { channelConnected: cConnected, channelNotConnected: cNot, handleMissing: cMissing }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ---------------------------------------------------------------------------
// NEW USERS (date-wise list, WhatsApp outreach, bell, "contacted" tracking)
// All dates use Asia/Kolkata (IST): the day changes at 12:00 AM IST.
// ---------------------------------------------------------------------------
const IST_MS = 5.5 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const PLAN_VALID_MS = Number(process.env.PLAN_VALID_DAYS || 30) * DAY_MS; // same value routes/subscription.js uses
const NEW_USERS_PAGE_SIZE = 50;
const HAS_MOBILE = { $exists: true, $nin: [null, ''] };
// statuses that do NOT count as a finished upload (adjust here if your Video model uses other names)
const NOT_DONE_VIDEO_STATUSES = ['failed', 'queued', 'processing'];

// Start (00:00 IST) of today, or of `daysBack` days earlier, as a real Date.
const istDayStart = (daysBack = 0) => {
  const istNow = Date.now() + IST_MS;
  const startIst = Math.floor(istNow / DAY_MS) * DAY_MS;
  return new Date(startIst - IST_MS - daysBack * DAY_MS);
};

// Users with a paid Rs10 month that is still running (same rule as GET /api/subscription/status).
const getSubscribedUserIds = () =>
  Transaction.distinct('user', {
    type: 'subscription_charge',
    status: 'approved',
    cashfreeOrderId: /^TM/,
    utrNumber: { $ne: 'EXPIRED' },
    reviewedAt: { $gte: new Date(Date.now() - PLAN_VALID_MS) }
  });

const NEW_USER_SELECT = LITE_SELECT;

// @route GET /api/admin/new-users?filter=&days=&search=&page=
router.get('/new-users', async (req, res) => {
  try {
    const filter = String(req.query.filter || 'all');
    const days = Math.max(0, parseInt(req.query.days, 10) || 0); // 0 = all time
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const search = String(req.query.search || '').trim().slice(0, 100);
    const channel = String(req.query.channel || '');

    const subIds = await getSubscribedUserIds();

    const and = [{ role: 'user' }];
    if (days > 0) and.push({ createdAt: { $gte: istDayStart(days - 1) } }); // 1 = today, 2 = today + yesterday ...
    if (filter === 'with_mobile') and.push({ mobile: HAS_MOBILE });
    else if (filter === 'no_mobile') and.push({ $or: [{ mobile: { $exists: false } }, { mobile: null }, { mobile: '' }] });
    else if (filter === 'subscribed') and.push({ _id: { $in: subIds } });
    else if (filter === 'not_subscribed') and.push({ _id: { $nin: subIds } });
    else if (filter === 'not_contacted') and.push({ contacted: { $ne: true } });
    const channelCond = channelCondition(channel);
    if (channelCond) and.push(channelCond);

    if (search) {
      const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      and.push({ $or: [{ username: regex }, { email: regex }, { name: regex }, { mobile: regex }, { phone: regex }, { userId: regex }] });
    }
    const query = { $and: and };

    const todayStart = istDayStart(0);
    const base = { role: 'user' };
    const [rows, total, cToday, cYesterday, cLast7, cAll, cTodayMobile, cAllMobile, cNotSub, cNotContacted, cChConnected, cChNot, cChMissing] = await Promise.all([
      User.find(query)
        .select(NEW_USER_SELECT)
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * NEW_USERS_PAGE_SIZE)
        .limit(NEW_USERS_PAGE_SIZE)
        .lean(),
      User.countDocuments(query),
      User.countDocuments({ ...base, createdAt: { $gte: todayStart } }),
      User.countDocuments({ ...base, createdAt: { $gte: istDayStart(1), $lt: todayStart } }),
      User.countDocuments({ ...base, createdAt: { $gte: istDayStart(6) } }),
      User.countDocuments(base),
      User.countDocuments({ ...base, createdAt: { $gte: todayStart }, mobile: HAS_MOBILE }),
      User.countDocuments({ ...base, mobile: HAS_MOBILE }),
      User.countDocuments({ ...base, _id: { $nin: subIds } }),
      User.countDocuments({ ...base, contacted: { $ne: true } }),
      User.countDocuments({ ...base, ...channelCondition('connected') }),
      User.countDocuments({ ...base, ...channelCondition('not_connected') }),
      User.countDocuments({ ...base, ...channelCondition('handle_missing') })
    ]);

    // channel state, plan, uploads, campaign ... for THIS page only (see utils/userLite.js)
    const items = await enrichUsers(rows);

    res.json({
      success: true,
      items,
      page,
      pages: Math.max(1, Math.ceil(total / NEW_USERS_PAGE_SIZE)),
      total,
      counts: {
        today: cToday,
        yesterday: cYesterday,
        last7Days: cLast7,
        total: cAll,
        todayWithMobile: cTodayMobile,
        totalWithMobile: cAllMobile,
        notSubscribed: cNotSub,
        notContacted: cNotContacted,
        channelConnected: cChConnected,
        channelNotConnected: cChNot,
        handleMissing: cChMissing
      }
    });
  } catch (err) {
    console.error('❌ [admin/new-users]', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

// @route GET /api/admin/new-users/summary   (small + fast, polled by the bell)
router.get('/new-users/summary', async (req, res) => {
  try {
    const base = { role: 'user' };
    const todayStart = istDayStart(0);
    const [total, latest, today, todayWithMobile] = await Promise.all([
      User.countDocuments(base),
      User.findOne(base).sort({ createdAt: -1 }).select('createdAt').lean(),
      User.countDocuments({ ...base, createdAt: { $gte: todayStart } }),
      User.countDocuments({ ...base, createdAt: { $gte: todayStart }, mobile: HAS_MOBILE })
    ]);
    res.json({ success: true, total, latestCreatedAt: latest ? latest.createdAt : null, today, todayWithMobile });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// @route PATCH /api/admin/users/:id/contacted   { contacted: boolean, note?: string, campaign?: string }
router.patch('/users/:id/contacted', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid user id' });
    }
    const contacted = req.body.contacted === true;
    const set = { contacted, contactedAt: contacted ? new Date() : null };
    if (contacted && typeof req.body.note === 'string') set.contactNote = req.body.note.trim().slice(0, 300);
    if (!contacted) set.contactNote = '';
    // which message/segment this contact belongs to (Campaigns page). Cleared on undo.
    const CAMPAIGNS = ['new_user', 'no_channel', 'no_upload', 'free_finished', 'plan_expiring', 'plan_expired'];
    if (!contacted) set.contactCampaign = '';
    else if (typeof req.body.campaign === 'string' && CAMPAIGNS.includes(req.body.campaign)) set.contactCampaign = req.body.campaign;

    const user = await User.findOneAndUpdate({ _id: req.params.id, role: 'user' }, { $set: set }, { new: true })
      .select('contacted contactedAt contactNote contactCampaign')
      .lean();
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    res.json({ success: true, user: { _id: user._id, contacted: !!user.contacted, contactedAt: user.contactedAt, contactNote: user.contactNote || '', campaign: user.contactCampaign || '' } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// @route PATCH /api/admin/users/:id/force-logout
// Clears every saved refresh token for this user — their app will be forced
// back to the login screen the next time their short-lived access token expires.
// This does NOT delete any data. Their account, diamonds, videos, and
// connections are untouched — they just have to log back in.
router.patch('/users/:id/force-logout', async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user) return res.status(404).json({ success: false, message: 'User not found' });

  user.refreshTokens = [];
  await user.save();
  res.json({ success: true, message: `${user.username || user.email} has been logged out on all devices` });
});

// @route PATCH /api/admin/users/:id/toggle-active
// Suspends or reactivates a user account.
router.patch('/users/:id/toggle-active', async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user) return res.status(404).json({ success: false, message: 'User not found' });

  user.isActive = !user.isActive;
  if (!user.isActive) user.refreshTokens = []; // also force-logout when suspending
  await user.save();
  res.json({ success: true, message: `${user.username || user.email} is now ${user.isActive ? 'active' : 'suspended'}`, isActive: user.isActive });
});

// @route DELETE /api/admin/users/:id
// PERMANENTLY deletes a user account and everything tied to it. Actual
// cascade-delete logic lives in utils/user.js (deleteUserAccountCascade) —
// shared with the self-service DELETE /api/auth/delete-account route in
// routes/auth.js so there is exactly one place that knows how to fully wipe
// a user, not two copies that can drift apart.
router.delete('/users/:id', async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    if (user.role === 'admin') {
      return res.status(400).json({ success: false, message: 'Cannot delete an admin account from here' });
    }

    const { label, cloudinaryCleanup } = await deleteUserAccountCascade(user);

    const storageNote = cloudinaryCleanup.failed.length
      ? ` (${cloudinaryCleanup.failed.length} of ${cloudinaryCleanup.attempted} Cloudinary file(s) failed to delete — check server logs)`
      : '';

    res.json({
      success: true,
      message: `${label}'s account and all associated data has been permanently deleted${storageNote}`,
      cloudinaryCleanup
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ---------------------------------------------------------------------------
// Ratings (the in-app "Rate Us" ratings)
// ---------------------------------------------------------------------------
// @route GET /api/admin/ratings
// Finds the Rating model that routes/ratings.js registered (no model file needed here),
// returns every real rating with the user's Gmail, username, mobile, channel handle + logo.
router.get('/ratings', async (req, res) => {
  try {
    const Rating = require('../models/Rating');

    // skipped ("Maybe later") entries have stars = null and are left out
    const rows = await Rating.find({ skipped: { $ne: true }, stars: { $gte: 1 } }).sort({ createdAt: -1 }).limit(500).lean();
    const ids = [...new Set(rows.map((r) => String(r.user || r.userId || '')).filter(Boolean))];
    const users = ids.length
      ? await User.find({ _id: { $in: ids } })
          .select('userId name username email mobile mobileIsWhatsapp youtubeChannel.channelId youtubeChannel.channelTitle youtubeChannel.thumbnail youtubeChannel.customUrl')
          .lean()
      : [];
    const byId = new Map(users.map((u) => [String(u._id), u]));

    const breakdown = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    let sum = 0;
    const ratings = rows.map((r) => {
      const stars = Number(r.stars) || 0;
      if (breakdown[stars] !== undefined) breakdown[stars] += 1;
      sum += stars;
      return {
        _id: r._id,
        stars,
        reviewText: r.reviewText || r.review || '',
        email: r.email || '',
        createdAt: r.createdAt,
        user: byId.get(String(r.user || r.userId || '')) || null
      };
    });
    res.json({
      success: true,
      ratings,
      count: ratings.length,
      average: ratings.length ? Math.round((sum / ratings.length) * 10) / 10 : 0,
      breakdown
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ---------------------------------------------------------------------------
// Gift Codes
// ---------------------------------------------------------------------------

const _randomCode = (length = 8) => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I — avoids ambiguous codes
  let out = '';
  for (let i = 0; i < length; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
};

// @route POST /api/admin/gift-codes  { code?, diamondValue, label?, maxRedemptions? }
// If `code` is omitted, a random 8-character code is generated.
router.post('/gift-codes', async (req, res) => {
  try {
    const { code, diamondValue, label, maxRedemptions, expiresAt } = req.body;
    const value = Math.floor(Number(diamondValue));
    if (!Number.isFinite(value) || value < 1 || value > 100000) {
      return res.status(400).json({ success: false, message: 'Diamonds must be a number between 1 and 100000' });
    }
    let expiry = null;
    if (expiresAt) {
      expiry = new Date(expiresAt);
      if (isNaN(expiry.getTime())) return res.status(400).json({ success: false, message: 'Invalid expiry date' });
      if (expiry.getTime() <= Date.now()) return res.status(400).json({ success: false, message: 'Expiry must be in the future' });
    }

    let finalCode = (code || '').trim().toUpperCase();
    if (finalCode) {
      const exists = await GiftCode.findOne({ code: finalCode });
      if (exists) return res.status(409).json({ success: false, message: 'That code already exists — pick another or leave it blank to auto-generate.' });
    } else {
      // Regenerate on the rare collision rather than trusting one random draw.
      do {
        finalCode = _randomCode();
      } while (await GiftCode.findOne({ code: finalCode }));
    }

    const giftCode = await GiftCode.create({
      code: finalCode,
      diamondValue: value,
      label: label || '',
      createdBy: req.user._id,
      expiresAt: expiry,
      maxRedemptions: maxRedemptions ? Number(maxRedemptions) : null
    });

    res.status(201).json({ success: true, giftCode });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// @route GET /api/admin/gift-codes
router.get('/gift-codes', async (req, res) => {
  try {
    const giftCodes = await GiftCode.find().sort({ createdAt: -1 }).populate('createdBy', 'name email');
    res.json({ success: true, giftCodes });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// @route PATCH /api/admin/gift-codes/:id/toggle-active
router.patch('/gift-codes/:id/toggle-active', async (req, res) => {
  try {
    const giftCode = await GiftCode.findById(req.params.id);
    if (!giftCode) return res.status(404).json({ success: false, message: 'Gift code not found' });
    if (!giftCode.active && giftCode.expiresAt && giftCode.expiresAt.getTime() <= Date.now()) {
      return res.status(400).json({ success: false, message: 'This code has expired - create a new one.' });
    }
    giftCode.active = !giftCode.active;
    await giftCode.save();
    res.json({ success: true, giftCode });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Missing admin routes (subscriptions, notifications, videos, quota, live, error-logs, ai-usage, user profile/diamonds/free-uploads)
router.use(require('./adminOps'));
// Part 4: channel-connect popup settings, channel sync, funnel, segments, campaigns, Excel export
router.use(require('./adminGrowth'));

module.exports = router;

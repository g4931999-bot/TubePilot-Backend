const express = require('express');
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

// @route GET /api/admin/users?search=text
router.get('/users', async (req, res) => {
  const filter = { role: 'user' };
  const search = (req.query.search || '').trim();
  if (search) {
    const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ username: regex }, { email: regex }, { name: regex }, { userId: regex }];
  }
  const users = await User.find(filter)
    .select('-password -refreshTokens -youtubeChannel.accessToken -youtubeChannel.refreshToken')
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  res.json({ success: true, users });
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

module.exports = router;

// ---------------------------------------------------------------------------
// Shared helpers for the admin panel's user lists (Users, New Users, Segments, Excel).
//  - channel filters (connected / not_connected / handle_missing)
//  - "UserLite": one user + the extra facts the admin cards need
// IST (Asia/Kolkata) calendar days everywhere: the day changes at 12:00 AM IST.
// ---------------------------------------------------------------------------
const mongoose = require('mongoose');
const User = require('../models/User');
const Transaction = require('../models/Transaction');
const Video = require('../models/Video');

const DAY_MS = 24 * 3600 * 1000;
const IST_MS = 5.5 * 3600 * 1000;
const PLAN_VALID_MS = Number(process.env.PLAN_VALID_DAYS || 30) * DAY_MS;
const PAY_TYPES = ['diamond_purchase', 'subscription_charge'];
const DONE_VIDEO = ['uploaded', 'partially_uploaded'];

const HAS_MOBILE = { $exists: true, $nin: [null, ''] };
const MISSING = [null, ''];

// Start (00:00 IST) of today, or of `daysBack` days earlier.
const istDayStart = (daysBack = 0) => {
  const startIst = Math.floor((Date.now() + IST_MS) / DAY_MS) * DAY_MS;
  return new Date(startIst - IST_MS - daysBack * DAY_MS);
};

// channel = 'connected' | 'not_connected' | 'handle_missing' (anything else -> no filter)
const channelCondition = (channel) => {
  if (channel === 'connected') return { 'youtubeChannel.channelId': { $exists: true, $nin: MISSING } };
  if (channel === 'not_connected') {
    return { $or: [{ youtubeChannel: null }, { youtubeChannel: { $exists: false } }, { 'youtubeChannel.channelId': { $exists: false } }, { 'youtubeChannel.channelId': { $in: MISSING } }] };
  }
  if (channel === 'handle_missing') {
    return {
      'youtubeChannel.channelId': { $exists: true, $nin: MISSING },
      $or: [{ 'youtubeChannel.customUrl': { $exists: false } }, { 'youtubeChannel.customUrl': { $in: MISSING } }]
    };
  }
  return null;
};

// newest paid Rs10 month per user -> Map(userId string -> { paidAt, expiresAt, active })
const latestPlans = async (userIds = null) => {
  const match = { type: 'subscription_charge', status: 'approved', cashfreeOrderId: /^TM/, reviewedAt: { $ne: null } };
  if (userIds) match.user = { $in: userIds };
  const rows = await Transaction.aggregate([
    { $match: match },
    { $sort: { reviewedAt: -1 } },
    { $group: { _id: '$user', reviewedAt: { $first: '$reviewedAt' }, utrNumber: { $first: '$utrNumber' } } }
  ]);
  const now = Date.now();
  const map = new Map();
  rows.forEach((r) => {
    const expiresAt = new Date(new Date(r.reviewedAt).getTime() + PLAN_VALID_MS);
    map.set(String(r._id), { paidAt: r.reviewedAt, expiresAt, active: expiresAt.getTime() > now && r.utrNumber !== 'EXPIRED' });
  });
  return map;
};

const getSubscribedUserIds = async () => {
  const map = await latestPlans(null);
  return [...map.entries()].filter(([, p]) => p.active).map(([id]) => new mongoose.Types.ObjectId(id));
};

// what the admin cards/export need to read a user (never tokens / passwords)
const LITE_SELECT =
  'userId name username email phone mobile mobileIsWhatsapp avatar createdAt isActive diamondBalance freeUploadsRemaining ' +
  'contacted contactedAt contactNote contactCampaign channelReminderMuted ' +
  'youtubeChannel.channelId youtubeChannel.channelTitle youtubeChannel.thumbnail youtubeChannel.customUrl';

const enrichUsers = async (rows) => {
  if (!rows.length) return [];
  const ids = rows.map((r) => r._id);
  const [plans, paid, uploads] = await Promise.all([
    latestPlans(ids),
    Transaction.distinct('user', { user: { $in: ids }, type: { $in: PAY_TYPES }, status: 'approved' }).catch(() => []),
    Video.aggregate([
      { $match: { user: { $in: ids }, status: { $in: DONE_VIDEO } } },
      { $group: { _id: '$user', n: { $sum: 1 }, last: { $max: '$updatedAt' } } }
    ]).catch(() => [])
  ]);
  const paidSet = new Set(paid.map(String));
  const upMap = new Map(uploads.map((u) => [String(u._id), u]));

  return rows.map((u) => {
    const key = String(u._id);
    const ch = u.youtubeChannel;
    const connected = !!(ch && ch.channelId);
    const mobile = u.mobile || u.phone || undefined;
    const plan = plans.get(key);
    const up = upMap.get(key);
    return {
      _id: u._id,
      userId: u.userId,
      name: u.name || undefined,
      username: u.username || undefined,
      email: u.email || '',
      mobile,
      mobileIsWhatsapp: mobile ? !!u.mobileIsWhatsapp : false,
      avatar: u.avatar || undefined,
      createdAt: u.createdAt,
      isActive: u.isActive !== false,
      diamondBalance: u.diamondBalance || 0,
      channelConnected: connected,
      youtubeChannel: connected
        ? { channelId: ch.channelId, channelTitle: ch.channelTitle, thumbnail: ch.thumbnail, customUrl: ch.customUrl }
        : undefined,
      channelReminderMuted: !!u.channelReminderMuted,
      isSubscribed: !!(plan && plan.active),
      planExpiresAt: plan ? plan.expiresAt : undefined,
      hasEverPaid: paidSet.has(key),
      freeUploadsRemaining: u.freeUploadsRemaining || 0,
      uploadsDone: up ? up.n : 0,
      lastUploadAt: up ? up.last : null,
      contacted: !!u.contacted,
      contactedAt: u.contactedAt || undefined,
      contactNote: u.contactNote || undefined,
      campaign: u.contactCampaign || undefined
    };
  });
};

module.exports = {
  DAY_MS, IST_MS, PLAN_VALID_MS, PAY_TYPES, DONE_VIDEO, HAS_MOBILE, MISSING,
  istDayStart, channelCondition, latestPlans, getSubscribedUserIds, LITE_SELECT, enrichUsers
};

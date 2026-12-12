// [STRIPPED 75 bytes]
// PAYWALL - NEW MODEL (Frontend se match)
//   * Channel Connect = FREE, kabhi lock nahi hoga
//   * 3 Free Uploads = FREE, kabhi lock nahi hoga
//   * Free Uploads khatam hone ke baad hi Credit Store dikhega (Frontend handle karega)
//   * Ye file ab sirf backward-compat ke liye hai, kisi ko lock NAHI karegi
//   * PAYWALL_ENABLED=true bhi ho toh bhi lock nahi hoga - purana Rs1 wala model band hai
// [STRIPPED 75 bytes]
const Subscription = require('../models/Subscription');
const Transaction = require('../models/Transaction');
const { isConfigured: payuConfigured } = require('./payu');

const PAID_TXN_TYPES = ['diamond_purchase', 'live_plan_purchase', 'subscription_charge'];

const hasPaid = async (user) => {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if ((user.activeTier || 0) > 0) return true;
  if (user.subscription && user.subscription.isActive) return true;

  const sub = await Subscription.exists({
    user: user._id,
    $or: [{ status: 'active' }, { firstPaidAt: { $ne: null } }]
  });
  if (sub) return true;

  const txn = await Transaction.exists({ user: user._id, status: 'approved', type: { $in: PAID_TXN_TYPES } });
  return !!txn;
};

// ✅ FIX: Hamesha FALSE - koi bhi user lock nahi hoga
const PAYWALL_ENABLED = () => false;

const isLocked = async (user) => {
  return false;
};

// 【entity-Express¦canonical_name=express】 middleware - hamesha aage jaane dega, kabhi 402 nahi dega
const requirePaid = async (req, res, next) => {
  // Channel Connect / Upload ke liye payment ki zaroorat nahi hai
  return next();
};

module.exports = { hasPaid, isLocked, requirePaid, PAYWALL_ENABLED };

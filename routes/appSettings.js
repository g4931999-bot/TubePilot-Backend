// What the MOBILE APP reads (any logged-in user, not admin-only).
//   GET /api/settings/channel-reminder
//   -> { success, show, title, message, buttonText, days }
// `show` is true only while: the popup is switched on in the admin panel, the user has NOT connected a
// channel, the admin has not muted it for this user, and the user signed up within the last `days` days
// (Day 1 = sign-up day, IST). The app should call this on every app open and show the popup when show=true.
const express = require('express');
const { protect } = require('../middleware/auth');
const AppSetting = require('../models/AppSetting');
const { istDayStart } = require('../utils/userLite');

const router = express.Router();

router.get('/channel-reminder', protect, async (req, res) => {
  try {
    const doc = await AppSetting.findOne({ key: 'channelReminder' }).lean();
    const cfg = { enabled: false, days: 7, title: '', message: '', buttonText: '', ...(doc ? doc.value : {}) };
    const u = req.user;
    const connected = !!(u.youtubeChannel && u.youtubeChannel.channelId);
    const inWindow = u.createdAt && new Date(u.createdAt) >= istDayStart(cfg.days - 1);
    const show = !!cfg.enabled && !connected && !u.channelReminderMuted && !!inWindow;
    res.json({ success: true, show, title: cfg.title, message: cfg.message, buttonText: cfg.buttonText, days: cfg.days });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;

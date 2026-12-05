// Fills channel name / @handle / logo from YouTube for users whose connected channel info is incomplete.
// Uses the user's own saved refresh token (channels.list mine=true, 1 quota unit each).
const User = require('../models/User');
const { refreshAccessToken, getChannelInfo, isInvalidGrantError } = require('./youtube');
const { logError } = require('./errorLog');

const pickThumb = (snippet) => {
  const t = (snippet && snippet.thumbnails) || {};
  return (t.medium && t.medium.url) || (t.default && t.default.url) || (t.high && t.high.url) || '';
};

// -> { status: 'updated' | 'unchanged' | 'skipped' | 'failed', youtubeChannel?, message? }
const syncOneChannel = async (user) => {
  const ch = user.youtubeChannel;
  if (!ch || !ch.channelId) return { status: 'skipped', message: 'Channel not connected' };
  if (!ch.refreshToken) return { status: 'skipped', message: 'No saved YouTube login - user must reconnect' };

  try {
    const creds = await refreshAccessToken(ch.refreshToken);
    const info = await getChannelInfo(creds.access_token);
    if (!info) return { status: 'failed', message: 'YouTube returned no channel for this login' };

    const set = {
      'youtubeChannel.accessToken': creds.access_token,
      'youtubeChannel.tokenExpiryDate': creds.expiry_date
    };
    const title = info.snippet && info.snippet.title;
    const handle = info.snippet && info.snippet.customUrl;
    const thumb = pickThumb(info.snippet);
    let changed = false;
    if (title && title !== ch.channelTitle) { set['youtubeChannel.channelTitle'] = title; changed = true; }
    if (handle && handle !== ch.customUrl) { set['youtubeChannel.customUrl'] = handle; changed = true; }
    if (thumb && thumb !== ch.thumbnail) { set['youtubeChannel.thumbnail'] = thumb; changed = true; }

    await User.updateOne({ _id: user._id }, { $set: set });
    return {
      status: changed ? 'updated' : 'unchanged',
      youtubeChannel: {
        channelId: ch.channelId,
        channelTitle: set['youtubeChannel.channelTitle'] || ch.channelTitle,
        customUrl: set['youtubeChannel.customUrl'] || ch.customUrl,
        thumbnail: set['youtubeChannel.thumbnail'] || ch.thumbnail
      }
    };
  } catch (err) {
    const message = isInvalidGrantError && isInvalidGrantError(err)
      ? 'YouTube login expired - user must reconnect'
      : (err.message || 'YouTube error');
    logError('upload', `channel sync failed: ${message}`, { route: 'admin/channels/sync', user: user._id });
    return { status: 'failed', message };
  }
};

module.exports = { syncOneChannel };

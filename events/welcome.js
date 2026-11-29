'use strict';

const config = require('../config');
const logger = require('../utils/logger');
const cooldown = require('../utils/cooldown');
const { box } = require('../utils/format');

const MAX_NAMES = 5;
const COOLDOWN_SECONDS = 10;

function buildMessage(members) {
  const names = members
    .map((m) => (m.username ? `@${m.username}` : m.fullName))
    .filter(Boolean);

  const shown = names.slice(0, MAX_NAMES);
  const extra = names.length - shown.length;
  const lines = [];

  if (shown.length > 0) {
    lines.push(`Hello ${shown.join(', ')}${extra > 0 ? ` and ${extra} more` : ''}!`);
  }
  lines.push('Welcome to our group!');
  lines.push('Enjoy your stay 🤗');

  return box('WELCOME 🌸', lines);
}

function createHandler(bot) {
  return async function onMemberJoin(event) {
    try {
      if (!config.welcome.enabled) return;
      if (!event || !event.thread || !event.thread.isGroup) return;
      if (!Array.isArray(event.members) || event.members.length === 0) return;
      if (cooldown.consume(`welcome:${event.thread.id}`, COOLDOWN_SECONDS) > 0) return;

      await bot.connection.sendText(event.thread.id, buildMessage(event.members));
    } catch (err) {
      logger.error('Welcome message failed:', err.message);
    }
  };
}

module.exports = {
  name: 'welcome',
  version: '1.0.0',
  credits: 'Selim Sizu',
  createHandler,
};

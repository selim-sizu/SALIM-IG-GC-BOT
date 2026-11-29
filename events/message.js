'use strict';

const config = require('../config');
const logger = require('../utils/logger');
const cooldown = require('../utils/cooldown');
const permissions = require('../utils/permissions');
const mention = require('./mention');
const autoReply = require('./autoReply');

const SEEN_LIMIT = 500;

function createHandler(bot) {
  const seen = new Set();
  const order = [];

  function isDuplicate(id) {
    if (!id) return false;
    if (seen.has(id)) return true;

    seen.add(id);
    order.push(id);
    while (order.length > SEEN_LIMIT) {
      seen.delete(order.shift());
    }
    return false;
  }

  async function reply(ctx, text) {
    try {
      await ctx.reply(text);
    } catch (err) {
      logger.error('Could not send the reply:', err.message);
    }
  }

  async function runCommand(ctx) {
    const body = ctx.text.slice(bot.prefix.length).trim();
    if (!body) return;

    const parts = body.split(/\s+/);
    const name = parts.shift().toLowerCase();
    const command = bot.findCommand(name);

    if (!command) {
      const looksLikeCommand = /^[a-z0-9_]{1,30}$/.test(name);
      if (looksLikeCommand && cooldown.consume(`unknown:${ctx.sender.id}`, 10) === 0) {
        await reply(
          ctx,
          `❓ Unknown command: ${bot.prefix}${name}\nType ${bot.prefix}help to see all commands.`
        );
      }
      return;
    }

    ctx.args = parts;
    ctx.commandName = command.name;

    const access = permissions.check(command.permission, ctx);
    if (!access.allowed) {
      await reply(ctx, access.message);
      return;
    }

    if (!permissions.isOwner(ctx.sender)) {
      const seconds = Number.isFinite(command.cooldown)
        ? command.cooldown
        : config.commands.cooldownSeconds;
      const key = `cmd:${command.name}:${ctx.sender.id}`;
      const wait = cooldown.consume(key, seconds);

      if (wait > 0) {
        if (cooldown.consume(`notice:${key}`, 5) === 0) {
          await reply(
            ctx,
            `⏳ Please wait ${wait}s before using ${bot.prefix}${command.name} again.`
          );
        }
        return;
      }
    }

    try {
      await command.execute(ctx);
    } catch (err) {
      logger.error(`Command "${command.name}" failed:`, err);
      await reply(ctx, '⚠️ Something went wrong while running this command.');
    }
  }

  return async function onMessage(msg) {
    try {
      // This bot works in group chats only.
      if (!msg || !msg.thread || !msg.thread.isGroup) return;
      if (isDuplicate(msg.messageId)) return;

      const text = String(msg.text || '').trim();
      if (!text || text.length > config.commands.maxInputLength) return;

      const ctx = { ...msg, text, prefix: bot.prefix, args: [], bot };

      if (text.startsWith(bot.prefix)) {
        await runCommand(ctx);
        return;
      }

      if (await mention.handle(ctx)) return;
      await autoReply.handle(ctx);
    } catch (err) {
      logger.error('Message handler error:', err);
    }
  };
}

module.exports = {
  name: 'message',
  version: '1.0.0',
  credits: 'Selim Sizu',
  createHandler,
};

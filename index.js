
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');

const config = require('./config');
const logger = require('./utils/logger');
const connection = require('./connection/instagram');
const messageEvent = require('./events/message');
const welcomeEvent = require('./events/welcome');

// Loads every file inside commands/ automatically.
// A file can export one command or a list of commands.
function loadCommands() {
  const dir = path.join(__dirname, 'commands');
  const commands = new Map();
  const lookup = new Map();

  const files = fs
    .readdirSync(dir)
    .filter((file) => file.endsWith('.js'))
    .sort();

  for (const file of files) {
    let exported;
    try {
      exported = require(path.join(dir, file));
    } catch (err) {
      logger.error(`Could not load commands/${file}:`, err);
      continue;
    }

    const list = Array.isArray(exported) ? exported : [exported];

    for (const command of list) {
      if (!command || typeof command.name !== 'string' || typeof command.execute !== 'function') {
        logger.warn(`Skipped an invalid command in commands/${file}`);
        continue;
      }

      const name = command.name.toLowerCase();
      if (lookup.has(name)) {
        logger.warn(`Duplicate command name "${name}" in commands/${file} was skipped`);
        continue;
      }

      command.category = command.category || 'General';
      command.permission = command.permission || 'everyone';

      commands.set(name, command);
      lookup.set(name, command);

      for (const alias of command.aliases || []) {
        const aliasName = String(alias).toLowerCase();
        if (lookup.has(aliasName)) {
          logger.warn(`Alias "${aliasName}" in commands/${file} is already used and was skipped`);
          continue;
        }
        lookup.set(aliasName, command);
      }
    }
  }

  logger.info(`Loaded ${commands.size} commands`);
  return { commands, lookup };
}

// Small web page so Render sees that the app is alive.
function startServer() {
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      const status = connection.getStatus();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          instagramConnected: status.connected,
          uptimeSeconds: Math.floor(process.uptime()),
        })
      );
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`${config.bot.name} is running`);
  });

  server.listen(config.server.port, () => {
    logger.info(`Web server is listening on port ${config.server.port}`);
  });
}

async function main() {
  logger.info(`Starting ${config.bot.name} v${config.bot.version} by ${config.bot.developer}`);

  const { commands, lookup } = loadCommands();

  const bot = {
    startedAt: Date.now(),
    prefix: config.prefix,
    config,
    connection,
    commands,
    findCommand: (name) => lookup.get(String(name).toLowerCase()),
  };

  startServer();

  connection.on('message', messageEvent.createHandler(bot));
  connection.on('memberJoin', welcomeEvent.createHandler(bot));
  connection.on('fatal', (err) => {
    logger.error('The Instagram connection has stopped:', err.message);
  });

  try {
    await connection.start();
  } catch (err) {
    // The web server stays alive so you can read the logs on Render.
    logger.error('Could not start the Instagram connection:', err.message);
  }
}

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection:', reason);
});

process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception:', err);
});

process.on('SIGTERM', async () => {
  logger.info('Shutting down...');
  await connection.stop();
  process.exit(0);
});

main();

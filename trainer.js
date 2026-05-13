require('dotenv').config();
const fs = require('fs');
const db = require('./db');

// WhatsApp export line format (both 12h and 24h):
// [DD/MM/YYYY, HH:MM:SS] Sender: message
const LINE_RE = /^\[[\d/]+,\s[\d:]+(?:\s?[AP]M)?]\s(.+?):\s(.+)$/;

function parseChatText(content) {
  const lines = content.split('\n');
  const messages = [];
  let current = null;

  for (const line of lines) {
    const stripped = line.replace(/^﻿/, '').trim(); // strip BOM
    const match = stripped.match(LINE_RE);
    if (match) {
      if (current) messages.push(current);
      current = { sender: match[1].trim(), body: match[2].trim() };
    } else if (current && stripped) {
      current.body += ' ' + stripped;
    }
  }
  if (current) messages.push(current);

  return messages;
}

function parseChat(filePath) {
  return parseChatText(fs.readFileSync(filePath, 'utf8'));
}

function extractPairs(messages, myName) {
  const pairs = [];
  for (let i = 0; i < messages.length - 1; i++) {
    const incoming = messages[i];
    const reply = messages[i + 1];
    const isFromOther = incoming.sender.toLowerCase() !== myName.toLowerCase();
    const isFromMe = reply.sender.toLowerCase() === myName.toLowerCase();
    if (isFromOther && isFromMe) {
      pairs.push({ incoming: incoming.body, reply: reply.body });
    }
  }
  return pairs;
}

async function train(filePath, myName) {
  if (!filePath || !myName) {
    console.error('Usage: node trainer.js <chat.txt> "<your name>"');
    process.exit(1);
  }
  if (!fs.existsSync(filePath)) {
    console.error(`File not found: ${filePath}`);
    process.exit(1);
  }

  await db.init();

  console.log(`Parsing ${filePath} …`);
  const messages = parseChat(filePath);
  console.log(`  ${messages.length} messages parsed`);

  const pairs = extractPairs(messages, myName);
  console.log(`  ${pairs.length} reply pairs extracted`);

  for (const { incoming, reply } of pairs) {
    db.learnFromReply(incoming, reply);
  }

  console.log(`  ${pairs.length} style samples saved to DB`);
}

if (require.main === module) {
  const [, , filePath, myName] = process.argv;
  train(filePath, myName).catch(err => { console.error(err); process.exit(1); });
}

module.exports = { parseChatText, parseChat, extractPairs };

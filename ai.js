require('dotenv').config();
const Groq = require('groq-sdk');
const db   = require('./db');

// ─── Key pool ──────────────────────────────────────────────────────────────────
// Loads GROQ_API_KEY, GROQ_API_KEY_2, GROQ_API_KEY_3 … from env, skips blanks.
function loadKeys() {
  const keys = [];
  if (process.env.GROQ_API_KEY)   keys.push(process.env.GROQ_API_KEY);
  if (process.env.GROQ_API_KEY_2) keys.push(process.env.GROQ_API_KEY_2);
  if (process.env.GROQ_API_KEY_3) keys.push(process.env.GROQ_API_KEY_3);
  return keys.filter(k => k && !k.startsWith('placeholder'));
}

// ─── Model chain (tried in order when all keys for current model are exhausted)
const MODELS = [
  'llama-3.3-70b-versatile',
  'llama-3.1-70b-versatile',
  'llama-3.1-8b-instant',
];

// ─── Round-robin state ─────────────────────────────────────────────────────────
let keyIndex   = 0;   // current position in the key pool
let modelIndex = 0;   // current position in MODELS

function nextKey(keys) {
  keyIndex = (keyIndex + 1) % keys.length;
}

// ─── Prompt builder ────────────────────────────────────────────────────────────
function buildSystemPrompt(samples) {
  const examplesBlock = samples.length
    ? samples
        .map((s, i) => `Example ${i + 1}:\nIncoming: ${s.incoming}\nReply: ${s.reply}`)
        .join('\n\n')
    : 'No style samples yet. Reply naturally and helpfully.';

  return `You are a WhatsApp assistant replying on behalf of the user.
Mirror the user's personal communication style based on these past approved replies:

${examplesBlock}

Rules:
- Match tone, length, and vocabulary from the examples
- Be direct and conversational — no formal sign-offs
- Reply only with the message text, nothing else`;
}

function buildContextBlock(contextMessages) {
  if (!contextMessages || !contextMessages.length) return '';
  const myName = (process.env.MY_WHATSAPP_NAME || 'Madan').toLowerCase();
  const lines = contextMessages.map(m => {
    const who = m.sender.toLowerCase() === myName ? 'Me' : m.sender;
    return `${who}: ${m.body}`;
  });
  return `Conversation history:\n${lines.join('\n')}\n\nLatest message:\n`;
}

// ─── Core call with key + model rotation ──────────────────────────────────────
async function draftReply(incomingText) {
  const keys = loadKeys();
  if (keys.length === 0) throw new Error('No Groq API keys configured. Add GROQ_API_KEY to .env');

  const samples      = db.getStyleSamples();
  const systemPrompt = buildSystemPrompt(samples);

  // Track which (model, key) combinations we've already tried
  const totalSlots = MODELS.length * keys.length;
  let   attempts   = 0;

  while (attempts < totalSlots) {
    const model  = MODELS[modelIndex];
    const apiKey = keys[keyIndex];
    const client = new Groq({ apiKey });

    try {
      const response = await client.chat.completions.create({
        model,
        max_tokens: 512,
        messages: [
          { role: 'system',  content: systemPrompt },
          { role: 'user',    content: incomingText },
        ],
      });

      const text = response.choices[0]?.message?.content?.trim();
      if (!text) throw new Error('Empty response from Groq');

      console.log(`[AI] model=${model} key=${keyIndex + 1}`);
      return text;

    } catch (err) {
      const is429 = err?.status === 429 ||
                    err?.error?.type === 'rate_limit_exceeded' ||
                    String(err?.message).includes('Rate limit') ||
                    String(err?.message).includes('rate_limit');

      if (is429) {
        console.warn(`[AI] 429 on key ${keyIndex + 1} / model ${model} — rotating`);
        nextKey(keys);

        // If we've looped all keys for this model, advance to the next model
        if (keyIndex === 0) {
          modelIndex = (modelIndex + 1) % MODELS.length;
          console.warn(`[AI] All keys exhausted for ${model} → trying ${MODELS[modelIndex]}`);
        }

        attempts++;
        continue;
      }

      // Non-rate-limit error — rethrow immediately
      throw err;
    }
  }

  throw new Error('All Groq models and keys exhausted due to rate limits');
}

// ─── Context-aware wrapper ─────────────────────────────────────────────────────
async function draftReplyWithContext(incomingText, contextMessages) {
  const contextBlock = buildContextBlock(contextMessages);
  return draftReply(contextBlock + incomingText);
}

module.exports = { draftReply, draftReplyWithContext };

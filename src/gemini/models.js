'use strict';
// Model discovery: the list always comes from Google's API for YOUR key (nothing hard-coded),
// because Gemini models are renamed and retired often.

// Not text-generation models, even when they advertise generateContent.
const NON_TEXT = /image|tts|audio|live|embed|robotics|transcribe|translate|veo|imagen|lyria|aqa|computer-use|nano|banana/i;

function parseModel(name) {
  const m = /^gemini-(\d+(?:\.\d+)?)-(pro|flash-lite|flash)(.*)$/.exec(name);
  if (!m) return { name, tier: 3, version: 0, preview: /preview|exp/.test(name) };
  return { name, tier: m[2] === 'flash' ? 0 : m[2] === 'pro' ? 1 : 2, version: parseFloat(m[1]), preview: /preview|exp/.test(m[3]) };
}

/** details: [{ name, methods }] -> text-generation Gemini model names, best first (only used to order the dropdown; nothing is picked for you). */
function rankModels(details) {
  return details
    .filter(d => d.name.startsWith('gemini-') && Array.isArray(d.methods) && d.methods.includes('generateContent') && !NON_TEXT.test(d.name))
    .map(d => parseModel(d.name))
    .sort((a, b) => a.tier - b.tier || Number(a.preview) - Number(b.preview) || b.version - a.version || a.name.localeCompare(b.name))
    .map(m => m.name);
}

module.exports = { rankModels, parseModel };

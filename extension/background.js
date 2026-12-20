// Reels Second Brain — background service worker.
// Content scripts cannot read HttpOnly cookies (sessionid), so this does it on request.
function toNetscape(cookies) {
  const sessionExp = Math.floor(Date.now() / 1000) + 30 * 86400;
  const lines = ['# Netscape HTTP Cookie File'];
  for (const c of cookies) {
    if (!c.domain.includes('instagram.com')) continue;
    const exp = c.expirationDate ? Math.floor(c.expirationDate) : sessionExp;
    lines.push([
      (c.httpOnly ? '#HttpOnly_' : '') + c.domain,
      c.domain.startsWith('.') ? 'TRUE' : 'FALSE',
      c.path || '/',
      c.secure ? 'TRUE' : 'FALSE',
      exp,
      c.name,
      c.value,
    ].join('\t'));
  }
  return lines.join('\n') + '\n';
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'rsb-cookies') return;
  // only our own content script, running on an instagram.com tab
  if (sender.id !== chrome.runtime.id || !(sender.tab && /^https:\/\/www\.instagram\.com\//.test(sender.tab.url || ''))) {
    sendResponse({ ok: false, error: 'forbidden' });
    return;
  }
  chrome.cookies.getAll({ domain: 'instagram.com' })
    .then(cookies => sendResponse({
      ok: true,
      hasSession: cookies.some(c => c.name === 'sessionid'),
      text: toNetscape(cookies),
    }))
    .catch(e => sendResponse({ ok: false, error: String(e) }));
  return true; // async response
});

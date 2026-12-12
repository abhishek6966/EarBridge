// Pick the phone's own microphone. An AirPods mic sits against the earbud
// speaker and turns a high boost into an acoustic feedback loop.
function isBluetoothMicLabel(label) {
  return /airpods|airpod|bluetooth|headset|headphone|earbud|earbuds|\bbuds\b|earphone|beats|bose|jabra|galaxy buds|pixel buds/i.test(String(label || ''));
}

function scoreMicLabel(label) {
  const l = String(label || '');
  if (!l.trim()) return 0;
  if (isBluetoothMicLabel(l)) return -100;
  if (/iphone|ipad|ipod|built-?in|internal|earpiece|receiver|handset|macbook/i.test(l)) return 90;
  if (/(bottom|back|front|rear|top).*mic|mic.*(bottom|back|front|rear|top)/i.test(l)) return 70;
  if (/microphone|\bmic\b/i.test(l)) return 40;
  return 8;
}

function preferInputDevice(devices) {
  let best = null;
  let bestScore = -1e9;
  const list = devices || [];
  for (let i = 0; i < list.length; i++) {
    const d = list[i];
    if (!d) continue;
    if (d.kind && d.kind !== 'audioinput') continue;
    const score = scoreMicLabel(d.label);
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  return best;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { isBluetoothMicLabel, scoreMicLabel, preferInputDevice };
}

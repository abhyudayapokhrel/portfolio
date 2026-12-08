const messages = document.getElementById('m');
const form = document.getElementById('f');
const input = document.getElementById('q');
const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const normalize = text => (
  text
    .toLowerCase()
    .replace(/c\+\+/g, 'cpp')
    .replace(/xr-ai/g, 'xrai')
    .replace(/e-badapatra/g, 'ebadapatra')
    .replace(/edge-tts/g, 'edgetts')
    .replace(/lo-fi/g, 'lofi')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
);

const stem = word => {
  if (word.length <= 3) return word;
  if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith('ing') && word.length > 5) return word.slice(0, -3);
  if (word.endsWith('es') && word.length > 4 && /(?:sh|ch|x|z|s)es$/.test(word)) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss') && word.length > 3) return word.slice(0, -1);
  return word;
};

const editDistanceAtMostOne = (a, b) => {
  const lenA = a.length;
  const lenB = b.length;
  if (Math.abs(lenA - lenB) > 1) return false;

  let i = 0;
  let j = 0;
  let diffs = 0;

  while (i < lenA && j < lenB) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
      continue;
    }
    diffs += 1;
    if (diffs > 1) return false;
    if (lenA > lenB) i += 1;
    else if (lenB > lenA) j += 1;
    else {
      i += 1;
      j += 1;
    }
  }

  return true;
};

const compileEngine = profile => {
  const rules = profile.rules || [];
  const exactIndex = new Map();
  const stemIndex = new Map();
  const phraseMatchers = [];
  const fuzzyVocabulary = [];

  const addToIndex = (index, key, ruleIndex) => {
    let list = index.get(key);
    if (!list) {
      list = [];
      index.set(key, list);
    }
    if (!list.includes(ruleIndex)) list.push(ruleIndex);
  };

  rules.forEach((rule, ruleIndex) => {
    const seenKeywords = new Set();
    (rule.keywords || []).forEach(rawKeyword => {
      const normalized = normalize(rawKeyword);
      if (!normalized || seenKeywords.has(normalized)) return;
      seenKeywords.add(normalized);

      if (normalized.includes(' ')) {
        phraseMatchers.push({
          ruleIndex,
          padded: ` ${normalized} `,
          weight: normalized.split(' ').length * 4
        });
        return;
      }

      addToIndex(exactIndex, normalized, ruleIndex);
      const rooted = stem(normalized);
      if (rooted !== normalized) addToIndex(stemIndex, rooted, ruleIndex);
      if (normalized.length >= 5) fuzzyVocabulary.push({ token: normalized, ruleIndex });
    });

    (rule.phrases || []).forEach(rawPhrase => {
      const normalized = normalize(rawPhrase);
      if (!normalized) return;
      phraseMatchers.push({
        ruleIndex,
        padded: ` ${normalized} `,
        weight: normalized.split(' ').length * 4
      });
    });
  });

  const match = text => {
    const query = normalize(text);
    if (!query) return profile.fallback;

    const paddedQuery = ` ${query} `;
    const tokens = query.split(' ');
    const uniqueTokens = new Set(tokens);
    const scores = new Float64Array(rules.length);
    const hits = new Uint8Array(rules.length);

    for (let i = 0; i < phraseMatchers.length; i += 1) {
      const phrase = phraseMatchers[i];
      if (paddedQuery.includes(phrase.padded)) {
        scores[phrase.ruleIndex] += phrase.weight;
        hits[phrase.ruleIndex] = 1;
      }
    }

    uniqueTokens.forEach(token => {
      const tokenScored = new Uint8Array(rules.length);

      const exactMatches = exactIndex.get(token);
      if (exactMatches) {
        for (let i = 0; i < exactMatches.length; i += 1) {
          const idx = exactMatches[i];
          scores[idx] += 2;
          hits[idx] = 1;
          tokenScored[idx] = 1;
        }
      }

      const rooted = stem(token);
      const stemExact = rooted !== token ? exactIndex.get(rooted) : null;
      if (stemExact) {
        for (let i = 0; i < stemExact.length; i += 1) {
          const idx = stemExact[i];
          if (tokenScored[idx]) continue;
          scores[idx] += 1.5;
          hits[idx] = 1;
          tokenScored[idx] = 1;
        }
      }

      const stemMatches = stemIndex.get(rooted);
      if (stemMatches) {
        for (let i = 0; i < stemMatches.length; i += 1) {
          const idx = stemMatches[i];
          if (tokenScored[idx]) continue;
          scores[idx] += 1.5;
          hits[idx] = 1;
          tokenScored[idx] = 1;
        }
      }
    });

    let bestIndex = -1;
    let bestScore = 0;

    for (let i = 0; i < rules.length; i += 1) {
      if (!hits[i]) continue;
      const total = scores[i] + (rules[i].priority || 0);
      if (total > bestScore) {
        bestScore = total;
        bestIndex = i;
      }
    }

    if (bestIndex !== -1) return rules[bestIndex];

    // Lightweight typo tolerance (edit distance 1) only when exact matching finds nothing.
    uniqueTokens.forEach(token => {
      if (token.length < 5) return;
      for (let i = 0; i < fuzzyVocabulary.length; i += 1) {
        const entry = fuzzyVocabulary[i];
        if (editDistanceAtMostOne(token, entry.token)) {
          scores[entry.ruleIndex] += 1.25;
          hits[entry.ruleIndex] = 1;
        }
      }
    });

    for (let i = 0; i < rules.length; i += 1) {
      if (!hits[i]) continue;
      const total = scores[i] + (rules[i].priority || 0);
      if (total > bestScore) {
        bestScore = total;
        bestIndex = i;
      }
    }

    return bestIndex !== -1 ? rules[bestIndex] : profile.fallback;
  };

  return { match };
};

const enginePromise = fetch('data/chat-profile.json')
  .then(response => {
    if (!response.ok) throw new Error(`Profile data request failed: ${response.status}`);
    return response.json();
  })
  .then(compileEngine);

const addMessage = (text, isUser, link) => {
  const message = document.createElement('div');
  message.className = `msg${isUser ? ' me' : ''}`;
  message.append(document.createTextNode(text));

  if (link) {
    message.append(document.createTextNode(' '));
    const anchor = document.createElement('a');
    anchor.href = link.url;
    anchor.textContent = link.text;
    if (/^https?:\/\//i.test(link.url)) {
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
    }
    message.append(anchor);
  }

  messages.append(message);
  message.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion ? 'auto' : 'smooth' });
};

const send = async text => {
  const message = text.trim();
  if (!message) return;

  addMessage(message, true);
  input.value = '';

  try {
    const engine = await enginePromise;
    const answer = engine.match(message);
    addMessage(answer.response, false, answer.link);
  } catch (error) {
    console.error('Unable to load chat profile data.', error);
    addMessage('I can’t load my profile information right now. Please try again later.', false);
  }
};

form.addEventListener('submit', event => {
  event.preventDefault();
  send(input.value);
});

input.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    send(input.value);
  }
});

document.querySelectorAll('.chip').forEach(chip => {
  chip.addEventListener('click', () => send(chip.textContent));
});

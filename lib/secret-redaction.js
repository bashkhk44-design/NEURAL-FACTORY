'use strict';

const SECRET_KEYS = new Set([
  'password', 'passwd', 'secret', 'apikey', 'apisecret', 'accesskey',
  'accesstoken', 'refreshtoken', 'sessiontoken', 'clientsecret',
  'providersecret', 'authorization', 'privatekey', 'credential',
  'credentials', 'providercredential', 'providercredentials', 'bottoken',
  'telegramtoken', 'token'
]);

function isSecretKey(key) {
  // Match complete credential field names, not arbitrary descriptive names
  // such as secretsOwner, secretDescription, or credentialPolicy.
  const normalized = String(key)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[_-]/g, '');
  return [...SECRET_KEYS].some(secretKey =>
    normalized.endsWith(secretKey) || normalized.endsWith(secretKey + 's')
  );
}
const PRIVATE_KEY_BLOCK = /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/g;
const ASSIGNED_SECRET = /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|client[_-]?secret|password|passwd|authorization|private[_-]?key|secret|token)\b(["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi;
// Also recognize common environment-variable names whose prefixes (OPENAI_, AWS_,
// Telegram bot names, service names, etc.) prevent a plain word-boundary match.
const ENV_ASSIGNED_SECRET = /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|SESSION[_-]?TOKEN|BOT[_-]?TOKEN|TELEGRAM[_-]?TOKEN|TOKEN|CLIENT[_-]?SECRET|SECRET[_-]?ACCESS[_-]?KEY|PRIVATE[_-]?KEY|PASSWORD|PASSWD|CREDENTIALS?))\b(["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi;
const CONNECTION_ENV_ASSIGNED = /\b((?:DATABASE|POSTGRES(?:QL)?|PG|DB|REDIS|MONGO(?:DB)?|MYSQL)(?:_[A-Z0-9]+)*_(?:URL|URI|DSN|CONNECTION_STRING))\b(["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi;
const DB_PASSWORD_ASSIGNED = /\b(PGPASSWORD|MYSQL_PWD)\b(["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi;
const AUTHENTICATED_CONNECTION_URI = /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss):\/\/[^:@/\s]+:[^@/\s]+@[^\s"'<>]+/gi;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const PROVIDER_TOKEN = /\b(?:sk_(?:live|test)_[A-Za-z0-9]{12,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|ya29\.[A-Za-z0-9._-]{20,})\b/g;
// Telegram bot tokens can appear as raw text without a key name or assignment.
// A numeric bot ID followed by a long secret suffix is distinctive enough to detect.
const TELEGRAM_BOT_TOKEN = /\b\d{5,15}:[A-Za-z0-9_-]{30,}\b/g;
const CARD_CANDIDATE = /(?<![A-Za-z0-9_-])(?:\d[ -]*?){13,19}(?![A-Za-z0-9_-])/g;

function passesLuhn(value) {
  const digits = String(value).replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let doubleDigit = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = Number(digits[i]);
    if (doubleDigit) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    doubleDigit = !doubleDigit;
  }
  return sum % 10 === 0;
}


// In generated source code, a generic variable named "token" is common
// (for example, a pagination cursor). Treat it as a secret only when it has
// a known credential format or an environment-variable credential name.
const GENERATED_FILE_ASSIGNED_SECRET = /\\b(api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|client[_-]?secret|password|passwd|authorization|private[_-]?key|secret)\\b(["']?\\s*[:=]\\s*)("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\s,;]+)/gi;

function containsCredentialLikeContent(value) {
  const input = String(value);
  const patterns = [
    PRIVATE_KEY_BLOCK,
    ENV_ASSIGNED_SECRET,
    CONNECTION_ENV_ASSIGNED,
    DB_PASSWORD_ASSIGNED,
    AUTHENTICATED_CONNECTION_URI,
    GENERATED_FILE_ASSIGNED_SECRET,
    BEARER,
    JWT,
    PROVIDER_TOKEN,
    TELEGRAM_BOT_TOKEN
  ];
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    if (pattern.test(input)) return true;
  }
  CARD_CANDIDATE.lastIndex = 0;
  let match;
  while ((match = CARD_CANDIDATE.exec(input)) !== null) {
    if (passesLuhn(match[0])) return true;
  }
  return false;
}

function redactString(value) {
  let redacted = String(value);
  let changed = false;
  const replace = (pattern, replacement) => {
    redacted = redacted.replace(pattern, (...args) => {
      const match = args[0];
      const nextValue = typeof replacement === 'function' ? replacement(...args) : replacement;
      if (nextValue !== match) changed = true;
      return nextValue;
    });
  };
  replace(PRIVATE_KEY_BLOCK, '[REDACTED_PRIVATE_KEY]');
  replace(ENV_ASSIGNED_SECRET, (match, key, separator) => key + separator + '[REDACTED]');
  replace(CONNECTION_ENV_ASSIGNED, (match, key, separator) => key + separator + '[REDACTED]');
  replace(DB_PASSWORD_ASSIGNED, (match, key, separator) => key + separator + '[REDACTED]');
  replace(AUTHENTICATED_CONNECTION_URI, '[REDACTED_CONNECTION_STRING]');
  replace(ASSIGNED_SECRET, (match, key, separator) => key + separator + '[REDACTED]');
  replace(BEARER, 'Bearer [REDACTED]');
  replace(JWT, '[REDACTED_JWT]');
  replace(PROVIDER_TOKEN, '[REDACTED_TOKEN]');
  replace(TELEGRAM_BOT_TOKEN, '[REDACTED_TELEGRAM_BOT_TOKEN]');
  replace(CARD_CANDIDATE, match => passesLuhn(match) ? '[REDACTED_CARD]' : match);
  return { value: redacted, redacted: changed };
}

function redactSensitiveData(value, key = '') {
  if (isSecretKey(key)) return { value: '[REDACTED]', redacted: value !== undefined && value !== null && value !== '' };
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) {
    let redacted = false;
    const items = value.map(item => {
      const result = redactSensitiveData(item);
      redacted = redacted || result.redacted;
      return result.value;
    });
    return { value: items, redacted };
  }
  if (value && typeof value === 'object') {
    let redacted = false;
    const output = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      const result = redactSensitiveData(childValue, childKey);
      output[childKey] = result.value;
      redacted = redacted || result.redacted;
    }
    return { value: output, redacted };
  }
  return { value, redacted: false };
}

module.exports = { redactSensitiveData, redactString, containsCredentialLikeContent };

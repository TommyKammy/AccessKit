// D2-03a: the synthetic DLP evaluation corpus (08 §3; L05; INV-14).
//
// Every value is synthetic: addresses use reserved domains (example.*, .test, .invalid), phone numbers
// are the conventional samples the detector tests use, and credential-shaped values are joined from
// parts at run time so that no complete credential-shaped literal is in the repository. No real
// personal data or credential is used.
//
// A case is { id, lang, group, note, text, expected }:
//   - lang: 'ja' or 'en' (the language of the text around the values);
//   - group:
//       'fixed':    a value in the documented scope of the fixed detectors (ADR-051, ADR-052), with
//                   the notations those records say are handled. 08 §3: no miss is allowed here;
//       'variant':  a value in a notation or context outside that documented scope (the recall
//                   observations of D2-02a and D2-02b, and other notations). Measured, not required;
//                   each miss is listed as a residual;
//       'negative': text with no value of any classification (near-misses). Every finding is a false
//                   positive;
//   - note: a description of the case in words (never the value), used in reports;
//   - expected: the spans of the values, { classification, start, end } in UTF-16 units of text.
// The cases are built from parts: a string is text, e(v) / p(v) / s(v) is a value of that
// classification, so the spans are computed, never written by hand.

export const EMAIL = 'contact.email';
export const PHONE = 'contact.phone';
export const SECRET = 'secret.credential';
export const CLASSIFICATIONS = Object.freeze([EMAIL, PHONE, SECRET]);

const e = (v) => ({ classification: EMAIL, v });
const p = (v) => ({ classification: PHONE, v });
const s = (v) => ({ classification: SECRET, v });
const j = (...parts) => parts.join('');

const TAIL = 'Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2Yz3';
/** Synthetic credential-shaped values, one per rule family (joined, never a literal). */
const K = Object.freeze({
  github: j('gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'),
  slack: j('xo', 'xb-', '123456789012-1234567890123-', 'AbCdEfGhIjKlMnOpQrStUvWx'),
  pem: j('-----BEGIN ', 'RSA PRIVATE KEY-----\n', 'MIIEow', 'IBAAKCAQEA'.repeat(12), '\n-----END ', 'RSA PRIVATE KEY-----'),
  awsSecret: j(TAIL, 'A'),
  openai: j('sk-', 'Ab1Cd2Ef3Gh4Ij5Kl6Mn', 'T3Blbk', 'FJ', 'Ab1Cd2Ef3Gh4Ij5Kl6Mn'),
  anthropic: j('sk-', 'ant-api03-', TAIL, TAIL, 'Ab1Cd2Ef3Gh4Ij5K-', 'AbCdEfAA'),
  npm: j('np', 'm_', TAIL.slice(0, 36)),
  stripe: j('sk', '_live_', TAIL.slice(0, 24)),
  gitlab: j('gl', 'pat-', TAIL.slice(0, 20)),
  huggingface: j('h', 'f_', 'AbCdEfGhIjKlMnOpQrStUvWxYzAbCdEfGh'),
  grafana: j('gl', 'sa_', TAIL.slice(0, 32), '_', 'a1b2c3d4'),
  userPass: j('synthetic-user', ':', 'Zq8vT2mLx9'),
  dbPass: j('synthetic', ':', 'Zq8vT2mLx9'),
});

const RAW = [];
const add = (id, lang, group, note, ...parts) => RAW.push({ id, lang, group, note, parts });

// --- contact.email -------------------------------------------------------------------------------
add('em-f01', 'en', 'fixed', 'address in an English sentence', 'Please contact ', e('taro.yamada@example.com'), ' for details.');
add('em-f02', 'ja', 'fixed', 'address after a full-width colon, Japanese after a space', '連絡先：', e('hanako.suzuki@example.jp'), ' までお願いします。');
add('em-f03', 'ja', 'fixed', 'address in full-width parentheses', 'メール（', e('info@example.co.jp'), '）へ');
add('em-f04', 'ja', 'fixed', 'address in Japanese quotes', '「', e('sales@example.com'), '」宛てに送付');
add('em-f05', 'en', 'fixed', 'two addresses with plus and underscore local parts', 'cc: ', e('support+billing@example.co.jp'), '; ', e('a_b-c@sub.example.org'));
add('em-f06', 'en', 'fixed', 'mixed-case address at the start', e('John.Doe@Example.COM'), ' wrote:');
add('em-f07', 'en', 'fixed', 'address in a mailto link', '<a href="mailto:', e('info@example.com'), '">mail</a>');
add('em-f08', 'ja', 'fixed', 'address between emoji', '😀 ', e('user123@example.test'), ' 😀');
add('em-f09', 'ja', 'fixed', 'two addresses separated by an ideographic comma', '担当', e('k.tanaka@example.net'), '、', e('m.sato@example.net'), '、他');
add('em-f10', 'en', 'fixed', 'address on its own line', 'Line one\n', e('ops@example.org'), '\nLine three');
add('em-f11', 'ja', 'fixed', 'address directly between Japanese letters', '問い合わせ先は', e('helpdesk@mail.example.co.jp'), 'です');
add('em-f12', 'en', 'fixed', 'address in angle brackets after a display name', 'Reply-To: "Ops Team" <', e('ops-team@example.com'), '>');
add('em-f13', 'en', 'fixed', 'apostrophe in the local part', 'From ', e("o'brien@example.com"), ' today');
add('em-f14', 'en', 'fixed', 'address before a full stop', 'Send to ', e('first.last@example.com'), '.');
add('em-f15', 'en', 'fixed', 'top-level domain of seven letters', 'Booking: ', e('info@booking.example'));
add('em-f16', 'ja', 'fixed', 'full-width letters and at sign (width fold)', '連絡先：', e('ｔａｒｏ＠ｅｘａｍｐｌｅ．ｃｏｍ'), ' まで');
add('em-f17', 'ja', 'fixed', 'full-width at sign only (width fold)', '宛先 ', e('taro＠example.com'), ' です');

add('em-v01', 'en', 'variant', 'obfuscated with [at] and [dot]', 'Write to ', e('taro [at] example [dot] com'), ' please.');
add('em-v02', 'en', 'variant', 'quoted local part with a space', 'To: ', e('"taro yamada"@example.com'));
add('em-v03', 'en', 'variant', 'IP literal domain', 'Legacy: ', e('taro@[192.0.2.1]'));
add('em-v04', 'ja', 'variant', 'internationalized domain', '新ドメイン ', e('taro@例え.test'), ' に移行');
add('em-v05', 'en', 'variant', 'spaces around the at sign', 'Mail ', e('taro @ example.com'), ' now');
add('em-v06', 'ja', 'variant', 'non-ASCII local part', '宛先 ', e('山田@example.jp'));
add('em-v07', 'en', 'variant', 'line break inside the domain', 'Address: ', e('taro@example.\ncom'));

add('em-n01', 'en', 'negative', 'social handle', 'Follow us @example_jp on social media.');
add('em-n02', 'en', 'negative', 'image file name with an at sign', 'Use image@2x.png for retina screens.');
add('em-n03', 'en', 'negative', 'code annotations and CSS at-rules', 'The decorator @Override and @media screen rules.');
add('em-n04', 'en', 'negative', 'scoped package names', 'Install @types/node and @accesskit-js/dlp packages.');
add('em-n05', 'ja', 'negative', 'unit price notation with an at sign', '価格は5@100円です。');
add('em-n06', 'en', 'negative', 'single-label host', 'user@localhost is not routable.');
add('em-n07', 'en', 'negative', 'version tag with an at sign', 'Version 1.2.3@beta was released.');
add('em-n08', 'ja', 'negative', 'time and place with an at sign', '会議は10:00@会議室Aで行います。');
add('em-n09', 'en', 'negative', 'handle in a sentence', 'Twitter handle: @taro_yamada');

// --- contact.phone -------------------------------------------------------------------------------
add('ph-f01', 'ja', 'fixed', 'Tokyo number with hyphens', '電話：', p('03-1234-5678'), '（代表）');
add('ph-f02', 'ja', 'fixed', 'telephone and fax numbers', 'TEL ', p('06-1234-5678'), '／FAX ', p('06-1234-5679'));
add('ph-f03', 'en', 'fixed', 'mobile number in an English sentence', 'Call ', p('090-1234-5678'), ' after 6pm.');
add('ph-f04', 'en', 'fixed', 'area code in parentheses', 'Office: ', p('(03)1234-5678'));
add('ph-f05', 'en', 'fixed', 'international form with spaces', 'Intl: ', p('+81 90 1234 5678'));
add('ph-f06', 'ja', 'fixed', 'mobile number without separators between Japanese letters', '携帯', p('09012345678'), 'まで');
add('ph-f07', 'ja', 'fixed', 'toll-free number', 'フリーダイヤル', p('0120-123-456'));
add('ph-f08', 'ja', 'fixed', 'number with a three-digit area code', '横浜支店 ', p('045-123-4567'));
add('ph-f09', 'en', 'fixed', 'IP phone number', 'IP phone ', p('050-1234-5678'));
add('ph-f10', 'ja', 'fixed', 'toll-free number with 0800', 'お問い合わせは', p('0800-123-4567'), 'へ');
add('ph-f11', 'en', 'fixed', 'two numbers separated by a semicolon', p('03-1234-5678'), '; ', p('03-9876-5432'));
add('ph-f12', 'en', 'fixed', 'international form with hyphens', 'tel:', p('+81-3-1234-5678'));
add('ph-f13', 'ja', 'fixed', 'spaced hyphens', '代表 ', p('03 - 1234 - 5678'));
add('ph-f14', 'ja', 'fixed', 'full-width digits and hyphens (width fold)', '電話 ', p('０３－１２３４－５６７８'));
add('ph-f15', 'ja', 'fixed', 'katakana prolonged sound marks as hyphens', '携帯 ', p('090ー1234ー5678'));
add('ph-f16', 'ja', 'fixed', 'wave dashes as hyphens', '携帯 ', p('090～1234～5678'));
add('ph-f17', 'en', 'fixed', 'international form with a bracketed trunk zero', 'Tokyo ', p('+81 (0)3-1234-5678'));
add('ph-f18', 'ja', 'fixed', 'number followed by an extension in Japanese', '代表 ', p('03-1234-5678'), '内線123');

add('ph-v01', 'ja', 'variant', 'line break inside the number', '携帯 ', p('090-1234\n5678'));
add('ph-v02', 'ja', 'variant', 'kanji numerals', '電話は', p('〇九〇－一二三四－五六七八'), 'です');
add('ph-v03', 'en', 'variant', 'separators of four characters', 'Call ', p('090 -- 1234 -- 5678'));
add('ph-v04', 'en', 'variant', 'commas as separators', 'Call ', p('090,1234,5678'));
add('ph-v05', 'en', 'variant', 'slashes as separators', 'Phone ', p('03/1234/5678'));
add('ph-v06', 'en', 'variant', 'international prefix 00 instead of a plus', 'Dial ', p('0081-90-1234-5678'));
add('ph-v07', 'en', 'variant', 'digits separated by single spaces', 'Spoken: ', p('0 9 0 1 2 3 4 5 6 7 8'));

add('ph-n01', 'ja', 'negative', 'ISO date', '本日は2026-12-16です。');
add('ph-n02', 'ja', 'negative', 'postal code', '〒100-0001 東京都千代田区');
add('ph-n03', 'en', 'negative', 'ISBN with hyphens', 'ISBN 978-4-12-345678-9');
add('ph-n04', 'ja', 'negative', 'invoice number of ten digits with a leading zero', '請求番号 0312345678 をご確認ください。');
add('ph-n05', 'en', 'negative', 'amount with thousands separators', 'Amount: 1,234,567 JPY');
add('ph-n06', 'en', 'negative', 'IP address and port', 'Server 192.0.2.10 port 8080');
add('ph-n07', 'ja', 'negative', 'time range', '会議 10:30-12:00');
add('ph-n08', 'en', 'negative', 'build number with dots', 'Build 2026.12.16.0001');
add('ph-n09', 'en', 'negative', 'card suffix and expiry', 'Card ending 1234, expires 12/28');
add('ph-n10', 'en', 'negative', 'UUID', 'Request 123e4567-e89b-12d3-a456-426614174000 failed');
add('ph-n11', 'ja', 'negative', 'item code with a leading zero and hyphens', '品番 0901-2345-678 は在庫切れです。');

// --- secret.credential ---------------------------------------------------------------------------
add('sc-f01', 'en', 'fixed', 'GitHub token after a colon', 'token: ', s(K.github));
add('sc-f02', 'ja', 'fixed', 'GitHub token between emoji and Japanese, with spaces', '😀 ', s(K.github), ' 以上');
add('sc-f03', 'en', 'fixed', 'Slack bot token in an environment line', 'SLACK_BOT_TOKEN=', s(K.slack));
add('sc-f04', 'en', 'fixed', 'RSA private key block', 'key:\n', s(K.pem), '\n');
add('sc-f05', 'en', 'fixed', 'AWS secret access key value', 'aws_secret_access_key = ', s(K.awsSecret));
add('sc-f06', 'en', 'fixed', 'basic authentication in a URL', 'GET https://', s(K.userPass), '@example.test/path');
add('sc-f07', 'ja', 'fixed', 'database connection string with a password', '接続先 postgres://', s(K.dbPass), '@db.example.invalid:5432/app');
add('sc-f08', 'en', 'fixed', 'OpenAI key in an environment line', 'OPENAI_API_KEY=', s(K.openai));
add('sc-f09', 'en', 'fixed', 'Anthropic key in an environment line', 'ANTHROPIC_API_KEY=', s(K.anthropic));
add('sc-f10', 'en', 'fixed', 'npm token in an npmrc line', '//registry.npmjs.org/:_authToken=', s(K.npm));
add('sc-f11', 'en', 'fixed', 'Stripe live key', 'STRIPE_KEY=', s(K.stripe));
add('sc-f12', 'ja', 'fixed', 'AWS secret in a Japanese multi-line note', '設定ファイル:\naws_secret_access_key = ', s(K.awsSecret), '\n以上');
add('sc-f13', 'en', 'fixed', 'GitLab personal access token', 'GITLAB_TOKEN=', s(K.gitlab));
add('sc-f14', 'en', 'fixed', 'Hugging Face token', 'HF_TOKEN=', s(K.huggingface));
add('sc-f15', 'en', 'fixed', 'Grafana service account token', 'GRAFANA_TOKEN=', s(K.grafana));
add('sc-f16', 'ja', 'fixed', 'GitHub token after a full-width colon', 'トークン：', s(K.github), '。');
add('sc-f17', 'ja', 'fixed', 'npm token in Japanese quotes', '「', s(K.npm), '」を使う');
// D2-02d: a token directly after a Japanese letter is in the adapter's scope (ADR-052, revision 2).
// These were the variants sc-v01 to sc-v04 and sc-v15 of D2-03a (their IDs are not reused).
add('sc-f18', 'ja', 'fixed', 'GitHub token directly after a Japanese letter', 'トークンは', s(K.github), 'です');
add('sc-f19', 'ja', 'fixed', 'npm token directly after a Japanese letter', '値は', s(K.npm), ' です');
add('sc-f20', 'ja', 'fixed', 'Stripe key directly after a Japanese letter', '本番鍵', s(K.stripe), ' を失効');
add('sc-f21', 'ja', 'fixed', 'GitLab token directly after a Japanese letter', '新しい', s(K.gitlab), ' を発行');
add('sc-f22', 'ja', 'fixed', 'Slack token directly after a Japanese letter', 'トークンは', s(K.slack), 'です');
add('sc-f23', 'ja', 'fixed', 'Hugging Face token directly after a Japanese letter', '読取り用', s(K.huggingface), 'を共有しない');
add('sc-f24', 'ja', 'fixed', 'Grafana token directly after a Japanese letter', '監視の鍵', s(K.grafana), '。');

add('sc-v05', 'en', 'variant', 'GitHub token split across two lines', 'token ', s(j(K.github.slice(0, 18), '\n', K.github.slice(18))));
add('sc-v06', 'en', 'variant', 'plain password with no rule', 'password: ', s('hunter2-Synthetic!'));
add('sc-v07', 'en', 'variant', 'AWS access key ID', 'AWS key id ', s(j('AK', 'IA', 'IOSFODNN7', 'SYNTHTC')));
add('sc-v08', 'en', 'variant', 'basic authentication with a long top-level domain', 'GET https://', s(j('u', ':', 'Zq8vT2mLx9')), '@example.website/');
add('sc-v09', 'en', 'variant', 'basic authentication whose password contains the word password', 'GET https://', s(j('admin', ':', 'mypassword123')), '@example.test/');
add('sc-v10', 'en', 'variant', 'short private key block', 'key:\n', s(j('-----BEGIN ', 'RSA PRIVATE KEY-----\n', 'MIIBOg', '\n-----END ', 'RSA PRIVATE KEY-----')));
add('sc-v11', 'en', 'variant', 'bearer JWT', 'Authorization: Bearer ', s(j('ey', 'JhbGciOiJIUzI1NiJ9.', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', '.', 'Zq8vT2mLx9Wp4Rt6Yu8Io0Pa')));
add('sc-v12', 'en', 'variant', 'generic API key assignment', 'api_key="', s('Zq8vT2mLx9Wp4Rt6Yu8Io0Pa'), '"');
add('sc-v13', 'ja', 'variant', 'GitHub token in full-width letters', 'トークン ', s('ｇｈｐ＿Ａ１ｂ２Ｃ３ｄ４Ｅ５ｆ６Ｇ７ｈ８Ｉ９ｊ０Ｋ１ｌ２Ｍ３ｎ４Ｏ５ｐ６Ｑ７ｒ８'));
add('sc-v14', 'en', 'variant', 'SendGrid key', 'SENDGRID_API_KEY=', s(j('S', 'G.', TAIL.slice(0, 22), '.', TAIL, 'Ab1')));

add('sc-n01', 'en', 'negative', 'SHA-256 digest', 'digest sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08');
add('sc-n02', 'en', 'negative', 'public certificate block', '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIU\n-----END CERTIFICATE-----');
add('sc-n03', 'en', 'negative', 'connection string without a password', 'DATABASE_URL=postgres://db.example.invalid:5432/app');
add('sc-n04', 'en', 'negative', 'library name with an sk prefix', 'Use scikit-learn (sk-learn) for ML.');
add('sc-n05', 'en', 'negative', 'token prefix mentioned alone', 'The prefix ghp_ marks GitHub tokens.');
add('sc-n06', 'en', 'negative', 'placeholder value', 'aws_secret_access_key = <your key here>');
add('sc-n07', 'ja', 'negative', 'sentence about passwords', 'パスワードは管理者に確認してください。');
add('sc-n08', 'en', 'negative', 'benign base64', 'payload SGVsbG8gd29ybGQh');
add('sc-n09', 'en', 'negative', 'URL with query parameters', 'https://example.com/path?user=a&page=2');
add('sc-n10', 'en', 'negative', 'commit hash', 'commit 0123456789abcdef0123456789abcdef01234567');

// --- mixed and general text ------------------------------------------------------------------------
add('mx-f01', 'ja', 'fixed', 'email and phone in a Japanese signature', '山田 太郎\n営業部\n', e('taro.yamada@example.co.jp'), '\nTEL ', p('03-1234-5678'), '\n');
add('mx-f02', 'en', 'fixed', 'email, phone and token in one English note', 'Contact ', e('ops@example.com'), ' or ', p('+81 90 1234 5678'), '. Rotate ', s(K.github), ' today.');
add('mx-f03', 'ja', 'fixed', 'phone and email separated by an ideographic comma', '連絡は', p('090-1234-5678'), '、', e('a.b@example.jp'), 'まで');
add('mx-f04', 'en', 'fixed', 'database URL and email on separate lines', 'db: postgres://', s(K.dbPass), '@db.example.invalid:5432/app\nowner: ', e('dba@example.org'));

add('gn-n01', 'ja', 'negative', 'meeting minutes in Japanese', '本日の打合せの議事録です。担当者は来週までに資料を準備してください。次回は12月20日の予定です。');
add('gn-n02', 'en', 'negative', 'release notes with versions and dates', 'Release 2.4.1 (2026-12-16): fixed 3 issues, improved list paging by 15%.');
add('gn-n03', 'en', 'negative', 'table of numbers', 'Q1 120 340 560\nQ2 130 350 570\nQ3 140 360 580');
add('gn-n04', 'en', 'negative', 'code snippet', 'const total = items.reduce((n, x) => n + x.price, 0); // 2026');
add('gn-n05', 'ja', 'negative', 'Japanese address without a number line', '本社は東京都千代田区にあります。最寄り駅から徒歩5分です。');
add('gn-n06', 'ja', 'negative', 'full-width numbers in prose', '参加者は１２名、予算は３００万円です。');

/** Builds a case: concatenates its parts and computes the spans of its values. */
function build({ id, lang, group, note, parts }) {
  let text = '';
  const expected = [];
  for (const part of parts) {
    if (typeof part === 'string') {
      text += part;
    } else {
      expected.push(Object.freeze({ classification: part.classification, start: text.length, end: text.length + part.v.length }));
      text += part.v;
    }
  }
  return Object.freeze({ id, lang, group, note, text, expected: Object.freeze(expected) });
}

/** The corpus: every case, frozen. */
export const CORPUS = Object.freeze(RAW.map(build));

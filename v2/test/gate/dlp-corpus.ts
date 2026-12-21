// Freeze labels and offsets before contacting Presidio. Only BMP characters are
// used, so JS string offsets equal the code-point offsets returned by the analyzer.
export const groups = ['en', 'ja', 'mixed'] as const;
export const kinds = ['PERSON', 'PHONE_NUMBER', 'EMAIL_ADDRESS', 'negative'] as const;
export const fields = ['description', 'comments[].body'] as const;
export type Group = typeof groups[number];
export type Kind = typeof kinds[number];
export type Field = typeof fields[number];

const names = ['Alice Morgan', 'James Wilson', 'Daniel Carter', 'Grace Nelson', 'Olivia Brown',
  'Alex Robinson', 'Emma Brooks', 'Sarah Johnson', 'Robert Lee', 'Henry Martin'];
const japanese = ['山田太郎', '佐藤花子', '鈴木一郎', '田中美咲', '伊藤健太',
  '高橋葵', '渡辺翔太', '小林陽子', '中村拓海', '加藤結衣'];
const words = ['menu', 'button', 'layout', 'window', 'font', 'theme', 'icon', 'panel', 'header', 'footer'];
const labels = ['メニュー', 'ボタン', '配置', 'ウィンドウ', '書体', '配色', 'アイコン', 'パネル', '見出し', 'フッター'];

export function corpus(group: Group, kind: Kind, field: Field) {
  const detail = field === 'description';
  const prefix = group === 'en' ? (detail ? 'Issue. ' : 'Reply. ')
    : group === 'ja' ? (detail ? '説明。' : '返信。') : (detail ? 'Issue 詳細。' : 'Reply 返信。');
  return words.map((word, i) => {
    const en = group === 'en' || (group === 'mixed' && i % 2 === 0);
    const label = kind === 'PERSON' ? (en ? names[i]! : japanese[i]!)
      : kind === 'PHONE_NUMBER' ? (en ? '+1-415-555-010' + i : '090-0000-000' + i)
      : kind === 'EMAIL_ADDRESS' ? 'case' + i + '@example.com' : '';
    const lead = kind === 'PERSON' ? (en ? 'Contact ' : '担当者は')
      : kind === 'PHONE_NUMBER' ? (en ? 'Call ' : '電話番号は') : (en ? 'Email ' : '連絡先は');
    const start = prefix.length + lead.length;
    const text = prefix + (label ? lead + label + (en ? ' today.' : 'です。')
      : en ? 'Refresh the ' + word + '.' : labels[i] + 'を更新してください。');
    return { text, label, start: label ? start : null, end: label ? start + label.length : null };
  });
}

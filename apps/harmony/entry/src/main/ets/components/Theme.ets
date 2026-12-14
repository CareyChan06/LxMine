export const INK: ResourceColor = $r('app.color.page_background');
export const TEXT: ResourceColor = $r('app.color.text_primary');
export const MUTED: ResourceColor = $r('app.color.text_secondary');
export let ACCENT: ResourceColor = $r('app.color.text_accent');
export let ON_ACCENT: ResourceColor = $r('app.color.text_on_accent');
// —— 全局强调色可定制（设置 → 外观与背景 → 强调色），默认 #0079FF，白字蓝底 ——
const ACCENT_DEFAULT_RGB = '0079FF';
let accentRgb: string = ACCENT_DEFAULT_RGB;
/** 感知亮度 >0.58 的浅色强调色上，文字自动换为该色加深版（非纯黑），保证可读性。 */
export function inkOnAccent(hex: string): string {
  const rgb = hex.replace('#', '').toUpperCase();
  const r = parseInt(rgb.slice(0, 2), 16);
  const g = parseInt(rgb.slice(2, 4), 16);
  const b = parseInt(rgb.slice(4, 6), 16);
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  if (lum <= 0.58) {
    return '#FFFFFFFF';
  }
  const dim = (c: number): string => Math.min(255, Math.round(c * 0.22)).toString(16).padStart(2, '0').toUpperCase();
  return `#FF${dim(r)}${dim(g)}${dim(b)}`;
}
/** hex 传 '#RRGGBB' 自定义；传 null 恢复资源默认。 */
export function setAccentColor(hex: string | null): void {
  if (hex && /^#?[0-9a-fA-F]{6}$/.test(hex)) {
    accentRgb = hex.replace('#', '').toUpperCase();
    ACCENT = `#${accentRgb}`;
  } else {
    accentRgb = ACCENT_DEFAULT_RGB;
    ACCENT = $r('app.color.text_accent');
  }
  ON_ACCENT = inkOnAccent(`#${accentRgb}`);
}
export function accentColorHex(): string {
  return `#${accentRgb}`;
}
/** 强调色半透明底：aa 为两位 alpha 十六进制（如 '22' ≈ 13%）。 */
export function accentTint(aa: string): string {
  return `#${aa}${accentRgb}`;
}
export function formatTime(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${(seconds % 60).toString().padStart(2, '0')}`;
}
export function platformName(source: string): string {
  if (source === 'all') return '聚合';
  return source === 'wy' ? '网易云音乐' : source === 'tx' ? 'QQ 音乐' : source === 'kg' ? '酷狗音乐' : source === 'qishui' ? '汽水音乐' : source === 'mg' ? '咪咕音乐' : (source === 'hw' || source === 'huawei') ? '华为音乐' : source === 'local' ? '本地' : '酷我音乐';
}
export function devicePlatformName(platform: string): string {
  switch (platform) {
    case 'harmony': return 'HarmonyOS';
    case 'android': return 'Android';
    case 'win32':
    case 'windows': return 'Windows';
    case 'darwin': return 'macOS';
    case 'linux': return 'Linux';
    default: return platform || '未知平台';
  }
}
/** 平台 logo 角标：封面右上角用图标标注来源，替代文字（播控球等圆形封面不加）。 */
export function sourceBadge(source: string | undefined | null): Resource | null {
  if (!source) return null;
  if (source === 'wy') return $r('app.media.ic_src_wy');
  if (source === 'tx') return $r('app.media.ic_src_tx');
  if (source === 'kg') return $r('app.media.ic_src_kg');
  if (source === 'kw') return $r('app.media.ic_src_kw');
  if (source === 'hw' || source === 'huawei') return $r('app.media.ic_src_hw');
  return null;
}
export function formatPlayCount(count: number): string {
  if (count >= 100000000) return `${(count / 100000000).toFixed(1)}亿`;
  if (count >= 10000) return `${Math.round(count / 10000)}万`;
  return count > 0 ? `${count}` : '';
}

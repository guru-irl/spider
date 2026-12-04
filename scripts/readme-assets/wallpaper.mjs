// The README's Herdr desktop: dusk ribbons crossing at slight angles, blurred the way
// Herdr's window_blur frosts a real wallpaper, under the layout's own glass gradient.
// The glass is drawn inside the blur: Chromium dithers a CSS gradient as it paints it,
// and over this wallpaper that dither doubles the PNGs. A linear gradient blurs to itself.
export function duskWallpaper({ angle, gradient }) {
  // A ribbon in unit space: x runs along it (-1..1), y across it, with a gentle S-curve.
  const ribbon = 'M-1,-0.55 C-0.45,-1.05 0.25,0.05 1,-0.45 L1,0.55 C0.3,1.05 -0.35,-0.05 -1,0.5 Z';
  const ribbons = [
    // [from, to, opacity, centre x, centre y, angle, length, thickness]
    ['#232a6e', '#3f2f86', 0.95, 520, 230, -24, 2600, 360],
    ['#16457c', '#1f6f8f', 0.9, 860, 470, -31, 2600, 250],
    ['#4b2470', '#7a2f66', 0.9, 1180, 770, -20, 2600, 420],
  ];
  const gradients = ribbons.map(([from, to], i) => `<linearGradient id="r${i}"><stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient>`);
  const shapes = ribbons.map(([, , opacity, x, y, turn, length, thickness], i) =>
    `<path d="${ribbon}" fill="url(#r${i})" opacity="${opacity}" transform="translate(${x} ${y}) rotate(${turn}) scale(${length / 2} ${thickness / 2})"/>`);
  // CSS's gradient line for `angle` across the 1600x800 box: centred, with length |w sin| + |h cos|.
  const t = angle * Math.PI / 180, dx = Math.sin(t), dy = -Math.cos(t);
  const half = (1600 * Math.abs(dx) + 800 * Math.abs(dy)) / 2;
  const [x1, y1, x2, y2] = [800 - dx * half, 400 - dy * half, 800 + dx * half, 400 + dy * half].map(n => +n.toFixed(1));
  const stops = gradient.map((hex, i) => `<stop offset="${i / (gradient.length - 1)}" stop-color="${hex.slice(0, 7)}" stop-opacity="${(parseInt(hex.slice(7, 9) || 'ff', 16) / 255).toFixed(3)}"/>`);
  const cover = 'x="-400" y="-400" width="2400" height="1600"'; // Past every edge, so the blur doesn't fade them.
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 800" preserveAspectRatio="xMidYMid slice"><defs>`
    + `<linearGradient id="base" x2="1" y2="1"><stop offset="0" stop-color="#0b0d1a"/><stop offset="1" stop-color="#141226"/></linearGradient>`
    + `<radialGradient id="glow"><stop offset="0" stop-color="#c0603e" stop-opacity="0.5"/><stop offset="1" stop-color="#c0603e" stop-opacity="0"/></radialGradient>`
    + `<linearGradient id="glass" gradientUnits="userSpaceOnUse" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}">${stops.join('')}</linearGradient>`
    + `${gradients.join('')}<filter id="frost" x="-25%" y="-25%" width="150%" height="150%" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="56"/></filter></defs>`
    + `<g filter="url(#frost)"><rect ${cover} fill="url(#base)"/>${shapes.join('')}`
    + `<ellipse cx="170" cy="780" rx="460" ry="300" fill="url(#glow)"/><rect ${cover} fill="url(#glass)"/></g></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

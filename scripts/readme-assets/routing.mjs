export const routingSize = [900, 604];
const kinds = [
  ['routine', '#a5e075', ['a small edit or', 'a focused test']],
  ['intensive', '#5fd7e8', ['a lot of work that', 'follows a known', 'pattern']],
  ['integration', '#82aaff', ['a feature or fix', 'that uses known', 'interfaces']],
  ['difficult', '#c099ff', ['a diagnosis, or', 'constraints that', 'affect each other']],
  ['architecture', '#ffb86b', ['open-ended design', 'with conflicting', 'constraints']],
];

/** The decision tree behind automatic worker routing. `refs` maps each kind to `provider/model:level`. */
export function routingTree(refs) {
  const [width, height] = routingSize, middle = width / 2;
  const question = '#ff8fa3', plain = '#d8d8de', quiet = '#b4b4ba', soft = '#d6d6db', base = '#131317';
  const lines = [], shapes = [];
  const text = (x, y, value, { size = 15, weight = 400, anchor = 'middle', color = '#f2f2f4' } = {}) =>
    shapes.push(`<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" text-anchor="${anchor}" fill="${color}">${value}</text>`);
  const line = (path, color, dashed) =>
    lines.push(`<path d="${path}" fill="none" stroke="${color}" stroke-width="2.25"${dashed ? ' stroke-dasharray="6 5"' : ''}/>`);
  const arrow = (x, y, color) => shapes.push(`<path d="M${x - 5.5} ${y - 9}h11l-5.5 9z" fill="${color}"/>`);
  const box = (x, y, w, h, color, tint) =>
    shapes.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${base}"/><rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${color}" fill-opacity="${tint}" stroke="${color}" stroke-width="1.5"/>`);
  const ask = (y, w, h) => {
    const x = middle - w / 2, points = `${x},${y} ${x + 24},${y - h / 2} ${x + w - 24},${y - h / 2} ${x + w},${y} ${x + w - 24},${y + h / 2} ${x + 24},${y + h / 2}`;
    shapes.push(`<polygon points="${points}" fill="${base}"/><polygon points="${points}" fill="${question}" fill-opacity=".18" stroke="${question}" stroke-width="1.5"/>`);
  };
  const down = (from, to) => { line(`M${middle} ${from}V${to}`, quiet); arrow(middle, to, quiet); };

  box(middle - 120, 28, 240, 42, plain, .08);
  text(middle, 54, 'A worker gets a task', { weight: 600 });
  down(70, 104);
  ask(129, 300, 50);
  text(middle, 134, 'Did you name a model?', { size: 16, weight: 600 });
  line(`M${middle - 150} 129H217`, quiet);
  shapes.push(`<path d="M217 123.5v11l-9 -5.5z" fill="${quiet}"/>`);
  text(262, 119, 'yes', { size: 14, color: quiet });
  box(28, 108, 180, 42, plain, .08);
  text(118, 134, 'Spider uses yours');
  down(154, 188);
  text(middle + 14, 176, 'no', { size: 14, color: quiet, anchor: 'start' });
  box(middle - 180, 188, 360, 42, plain, .08);
  text(middle, 214, 'A decision model scores five kinds');
  down(230, 264);
  ask(295, 356, 62);
  text(middle, 292, 'Is one kind clearly ahead?', { size: 16, weight: 600 });
  text(middle, 312, '75% sure and 20 points ahead', { size: 13, color: soft });

  const top = 408, w = 160, h = 168;
  line(`M${middle - 178} 295H72V${top - 6}`, quiet, true);
  arrow(72, top, quiet);
  text(236, 285, 'no', { size: 14, color: quiet });
  text(middle + 14, 346, 'yes', { size: 14, color: quiet, anchor: 'start' });
  // The first box also takes the dashed arrow, so its own arrow sits right of the centre.
  const ends = kinds.map((_, i) => 28 + i * (w + 11) + (i ? w / 2 : 104));
  line(`M${middle} 326V366`, quiet);
  line(`M${ends[0]} ${top - 6}V366H${ends.at(-1)}V${top - 6}`, quiet);
  for (const [i, [kind, color, summary]] of kinds.entries()) {
    const x = 28 + i * (w + 11), end = ends[i], left = { anchor: 'start' };
    const [, model, level] = refs[kind].match(/^[^/]+\/(.+):([^:]+)$/);
    if (i && i < kinds.length - 1) line(`M${end} 366V${top - 6}`, quiet);
    arrow(end, top, quiet);
    box(x, top, w, h, color, .13);
    shapes.push(`<rect x="${x}" y="${top}" width="${w}" height="4" fill="${color}"/>`);
    text(x + 12, top + 30, kind[0].toUpperCase() + kind.slice(1), { ...left, size: 17, weight: 600, color });
    for (const [n, row] of summary.entries()) text(x + 12, top + 52 + n * 18, row, { ...left, size: 13, color: soft });
    text(x + 12, top + 130, model, { ...left, weight: 600 });
    text(x + 12, top + 150, level, { ...left, size: 13, color: soft });
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" style="display:block;font-family:'README Mono';background:var(--herdr-backdrop) center/cover;outline:1px solid #6a6a73;outline-offset:-1px">${lines.join('')}${shapes.join('')}</svg>`;
}

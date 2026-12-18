// Each script is written to output/<job>/script.md for a person to read and
// edit. "approve" reads the file back, so edits there are what gets rendered.
// Claims start unticked ("- [ ]"); approve refuses while any are left.

const SECTIONS = ['Angle', 'Description', 'Tags', 'Visual instructions', 'Script', 'Claims to verify'];

export function toMarkdown(job) {
  const s = job.script;
  return [
    `# ${s.title}`,
    '',
    `<!-- Job ${job.id}. Edit anything below. Tick each claim once checked ("- [x]"), or delete it with the sentence it supports. Then: wbp approve ${job.id} -->`,
    `<!-- Inspired by: "${job.source.title}" (${job.source.views.toLocaleString()} views) https://youtu.be/${job.source.id} -->`,
    '',
    '## Angle',
    s.angle,
    '',
    '## Description',
    s.description,
    '',
    '## Tags',
    s.tags.join(', '),
    '',
    '## Visual instructions',
    s.visual_instructions,
    '',
    '## Script',
    s.script,
    '',
    '## Claims to verify',
    ...s.claims_to_verify.map((c) => `- [ ] ${c}`),
    '',
  ].join('\n');
}

export function fromMarkdown(md) {
  const lines = md.replace(/<!--[\s\S]*?-->/g, '').split('\n');
  const titleLine = lines.find((l) => l.startsWith('# '));
  if (!titleLine) throw new Error('script.md has no "# Title" line');
  const parts = {};
  let current = null;
  for (const line of lines) {
    const h = /^## (.+?)\s*$/.exec(line);
    if (h) {
      current = h[1];
      parts[current] = [];
    } else if (current) parts[current].push(line);
  }
  for (const name of SECTIONS) {
    if (!(name in parts)) throw new Error(`script.md is missing the "## ${name}" section`);
  }
  const text = (name) => parts[name].join('\n').trim();
  const claims = parts['Claims to verify'].map((l) => /^\s*-\s*\[( |x|X)\]\s*(.*)$/.exec(l)).filter(Boolean);
  return {
    title: titleLine.slice(2).trim(),
    angle: text('Angle'),
    description: text('Description'),
    tags: text('Tags').split(',').map((t) => t.trim()).filter(Boolean),
    visual_instructions: text('Visual instructions'),
    script: text('Script'),
    claims_to_verify: claims.map((m) => m[2]),
    unchecked: claims.filter((m) => m[1] === ' ').map((m) => m[2]),
  };
}

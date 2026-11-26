/** Usage: --before /file --after /file --vision /binary --crop x,y,w,h --family dialog --layout 6 */
import { pathToFileURL } from 'node:url';
import { auditPhysicalImages } from './lib/physical-audit.mjs';

export async function main(args = process.argv.slice(2)) {
  try {
    const options = {};
    const allowed = ['before', 'after', 'vision', 'crop', 'family', 'layout'];
    if (args.length !== 12) throw new Error('arguments');
    for (let i = 0; i < args.length; i += 2) {
      const name = args[i].slice(2);
      if (!args[i].startsWith('--') || !allowed.includes(name) || Object.hasOwn(options, name)) throw new Error('arguments');
      options[name] = args[i + 1];
    }
    if (!/^\d+,\d+,\d+,\d+$/.test(options.crop) || !/^(0|[1-9]\d?)$/.test(options.layout)) throw new Error('arguments');
    const [x, y, w, h] = options.crop.split(',').map(Number);
    const result = await auditPhysicalImages({ ...options, layout: Number(options.layout), crop: { x, y, w, h } });
    process.stdout.write(JSON.stringify(result) + '\n');
    return result.outcome === 'accepted' ? 0 : 1;
  } catch {
    process.stdout.write(JSON.stringify({ scope: 'fixture-received-events', outcome: 'refused', reason: 'invalid_arguments',
      beforeSha256: null, afterSha256: null, wrongBackgroundControls: null, inputAudit: null }) + '\n');
    return 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
